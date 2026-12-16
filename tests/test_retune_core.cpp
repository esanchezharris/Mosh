#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>

#include "PitchOracle.h"
#include "RetuneFixtures.h"
#include "audio/RealtimeAudioGuard.h"
#include "plugins/moshfx/retune/PitchTracker.h"
#include "plugins/moshfx/retune/RetuneCore.h"
#include "plugins/moshfx/retune/TuneCorrection.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <vector>

// Regression tests for the native AutoTune engine
// (docs/AUTOTUNE-SCOPE-2026-10-01.md). They prove the wiring and the stated
// properties on synthetic fixtures. They are NOT evidence of how it sounds on a
// real voice: Moshpit M009 passed a suite like this and was rejected by ear.

namespace
{
    using namespace mosh::moshfx::retune;
    namespace fx = mosh::tests::retune;

    struct TrackedHop
    {
        double f0Hz = 0.0;
        bool voiced = false;
    };

    std::vector<TrackedHop> streamFixture (const fx::VocalFixture& fixture, const std::vector<int>& blocks)
    {
        PitchTracker tracker;
        REQUIRE (tracker.prepare (fixture.sampleRate));
        std::vector<TrackedHop> hops;
        std::size_t at = 0, blockIndex = 0;
        while (at < fixture.samples.size())
        {
            const auto count = std::min ((std::size_t) blocks[blockIndex++ % blocks.size()], fixture.samples.size() - at);
            tracker.pushBlock (fixture.samples.data() + at, (int) count,
                               [&hops] (const PitchTracker::Hop& hop) { hops.push_back ({ hop.f0Hz, hop.voiced }); });
            at += count;
        }
        return hops;
    }

    // The time the evidence for hop `index` is centred on: the newest span of samples
    // and the same span one period earlier.
    double hopCentreSeconds (const fx::VocalFixture& fixture, std::size_t index, double f0Hz)
    {
        const auto s = PitchTracker::settingsFor (fixture.sampleRate);
        const double endSample = (double) s.windowFrames + (double) index * s.hopFrames;
        const double tau = f0Hz > 0.0 ? fixture.sampleRate / f0Hz : 0.0;
        return (endSample - s.span / 2.0 - tau / 2.0) / fixture.sampleRate;
    }

    // Ground-truth cents error per voiced hop, skipping a warm-up.
    std::vector<double> voicedErrors (const fx::VocalFixture& fixture, const std::vector<TrackedHop>& hops, int skipHops)
    {
        std::vector<double> errors;
        for (std::size_t i = (std::size_t) skipHops; i < hops.size(); ++i)
        {
            if (! hops[i].voiced || hops[i].f0Hz <= 0.0)
                continue;
            const double truth = fixture.f0At (hopCentreSeconds (fixture, i, hops[i].f0Hz));
            if (truth > 0.0)
                errors.push_back (fx::hzToCents (hops[i].f0Hz, truth));
        }
        return errors;
    }

    double hopSeconds48k()
    {
        const auto s = PitchTracker::settingsFor (48000.0);
        return (double) s.hopFrames / 48000.0;
    }

    double midiCentsToHz (double midiCents)
    {
        return 440.0 * std::pow (2.0, (midiCents - 6900.0) / 1200.0);
    }

    RetuneSettings hardChromatic()
    {
        RetuneSettings s;
        s.scale = 0;
        s.retuneMs = RetuneCore::kHardRetuneMs;
        s.amount = 1.0f;
        s.maxCorrectionCents = 100.0f;
        return s;
    }

    // Runs samples through a fresh core in fixed-size chunks.
    std::vector<float> render (const std::vector<float>& input, double sampleRate, const RetuneSettings& settings,
                               int chunk, std::vector<RetuneReadout>* readouts = nullptr, float lookaheadMs = 0.0f)
    {
        RetuneCore core;
        REQUIRE (core.prepare (sampleRate));
        core.setLookaheadMs (lookaheadMs);
        std::vector<float> out (input);
        for (std::size_t at = 0; at < out.size(); at += (std::size_t) chunk)
        {
            const int count = (int) std::min ((std::size_t) chunk, out.size() - at);
            const auto readout = core.process (out.data() + at, count, settings);
            if (readouts != nullptr)
                readouts->push_back (readout);
        }
        return out;
    }

    std::vector<float> lcgNoise (int samples, float gain)
    {
        std::vector<float> out ((std::size_t) samples);
        fx::detail::Lcg random (0x12345678u);
        for (auto& s : out)
            s = gain * (float) random.next();
        return out;
    }

    // Counts samples where out[i + latency] differs from in[i].
    int delayMismatches (const std::vector<float>& in, const std::vector<float>& out, int latency)
    {
        int mismatches = 0;
        for (std::size_t i = 0; i + (std::size_t) latency < in.size(); ++i)
            if (out[i + (std::size_t) latency] != in[i])
                ++mismatches;
        for (int i = 0; i < latency; ++i)
            if (out[(std::size_t) i] != 0.0f)
                ++mismatches;
        return mismatches;
    }
}

// ----------------------------------------------------------------------------
// Pitch tracker

TEST_CASE ("Retune tracker follows a steady detuned vowel within cents", "[retune][tracker]")
{
    const auto steady = fx::steadyDetunedFixture();
    const auto hops = streamFixture (steady, { 512 });
    REQUIRE (hops.size() > 20);
    const auto errors = voicedErrors (steady, hops, 6);
    REQUIRE (errors.size() > 10);
    const auto stats = fx::centsSeriesStats (errors);
    INFO ("median " << stats.median << " c, p95 " << stats.p95Abs << " c");
    CHECK (std::abs (stats.median) <= 5.0);
    CHECK (stats.p95Abs <= 20.0);
}

TEST_CASE ("Retune tracker hops are bit-identical under any chunking", "[retune][tracker]")
{
    const auto steady = fx::steadyDetunedFixture();
    const auto whole = streamFixture (steady, { (int) steady.samples.size() });
    for (const auto& blocks : { std::vector<int> { 128 }, std::vector<int> { 137 }, std::vector<int> { 512 },
                                std::vector<int> { 128, 137, 512, 64 } })
    {
        const auto chunked = streamFixture (steady, blocks);
        REQUIRE (chunked.size() == whole.size());
        bool identical = true;
        for (std::size_t i = 0; identical && i < chunked.size(); ++i)
            identical = chunked[i].f0Hz == whole[i].f0Hz && chunked[i].voiced == whole[i].voiced;
        CHECK (identical);
    }
}

TEST_CASE ("Retune tracker follows vibrato and a glissando", "[retune][tracker]")
{
    for (const auto& fixture : { fx::vibratoFixture(), fx::glissandoFixture() })
    {
        const auto errors = voicedErrors (fixture, streamFixture (fixture, { 256 }), 6);
        REQUIRE (errors.size() > 10);
        const auto stats = fx::centsSeriesStats (errors);
        INFO ("p95 " << stats.p95Abs << " c");
        CHECK (stats.p95Abs <= 30.0);
    }
}

TEST_CASE ("Retune tracker holds pitch on a breathy vowel", "[retune][tracker]")
{
    const auto breathy = fx::breathyFixture();
    const auto errors = voicedErrors (breathy, streamFixture (breathy, { 512 }), 6);
    REQUIRE (errors.size() > 10);
    CHECK (std::abs (fx::centsSeriesStats (errors).median) <= 10.0);
}

TEST_CASE ("Retune tracker marks a noise burst unvoiced and the vowels voiced", "[retune][tracker]")
{
    const auto phrase = fx::phraseFixture();
    const auto hops = streamFixture (phrase, { 512 });
    const auto s = PitchTracker::settingsFor (phrase.sampleRate);
    int truthVoiced = 0, agreed = 0, burstHops = 0, burstVoiced = 0;
    for (std::size_t i = 0; i < hops.size(); ++i)
    {
        // Judge only hops whose whole analysis window sits inside one region.
        const double end = ((double) s.windowFrames + (double) i * s.hopFrames) / phrase.sampleRate;
        const double start = end - (double) s.windowFrames / phrase.sampleRate;
        // The voicing hysteresis needs three more hops to follow a change.
        const double settle = 4.0 * s.hopFrames / phrase.sampleRate;
        if (phrase.voicedAt (start) && phrase.voicedAt (end) && phrase.voicedAt (start - settle)
            && (end < 0.4 || start - settle >= 0.52))
        {
            ++truthVoiced;
            agreed += hops[i].voiced ? 1 : 0;
        }
        if (start - settle >= 0.4 && end <= 0.52)
        {
            ++burstHops;
            burstVoiced += hops[i].voiced ? 1 : 0;
        }
    }
    REQUIRE (truthVoiced > 10);
    CHECK ((double) agreed / truthVoiced >= 0.8);
    // The burst is only 120 ms; any hop wholly inside it and past the hysteresis
    // must read unvoiced.
    CHECK (burstVoiced == 0);
    INFO ("burst hops judged: " << burstHops);
}

TEST_CASE ("Retune tracker follows a real octave step instead of latching", "[retune][tracker]")
{
    // Phase-continuous 220 -> 440 Hz step: the jump guard must accept it once it
    // persists, and the median ring must not hold the old octave.
    const auto step = fx::renderVocal (1.2, [] (double t) { return t < 0.5 ? 220.0 : 440.0; });
    const auto hops = streamFixture (step, { 512 });
    double worstLate = 0.0;
    int lateVoiced = 0;
    for (std::size_t i = 0; i < hops.size(); ++i)
    {
        const double t = hopCentreSeconds (step, i, hops[i].f0Hz);
        if (t > 0.7 && t < 1.1 && hops[i].voiced)
        {
            ++lateVoiced;
            worstLate = std::max (worstLate, std::abs (fx::hzToCents (hops[i].f0Hz, 440.0)));
        }
    }
    REQUIRE (lateVoiced > 10);
    CHECK (worstLate <= 50.0);
}

TEST_CASE ("Retune tracker hears a quiet vowel and ignores silence", "[retune][tracker]")
{
    // Peak 0.02 is roughly -40 dBFS RMS: well above the -50 dBFS gate.
    const auto quiet = fx::renderVocal (1.0, [] (double) { return 220.0; }, -1000.0, 48000.0, 0.02f);
    const auto errors = voicedErrors (quiet, streamFixture (quiet, { 512 }), 6);
    REQUIRE (errors.size() > 10);
    CHECK (std::abs (fx::centsSeriesStats (errors).median) <= 5.0);

    fx::VocalFixture silence;
    silence.samples.assign (48000, 0.0f);
    silence.f0At = [] (double) { return 0.0; };
    for (const auto& hop : streamFixture (silence, { 512 }))
        CHECK_FALSE (hop.voiced);
}

TEST_CASE ("Retune tracker keeps a noisy sustained note voiced", "[retune][tracker]")
{
    // Formant-shaped noise at the fixture's +2 dB setting: the strict threshold alone
    // drops about one hop in eight here, so the continuity rescue near the held pitch
    // has to carry the note.
    const auto noisy = fx::renderVocal (2.0, [] (double) { return fx::centsToHz (220.0, 35.0); }, 2.0);
    const auto hops = streamFixture (noisy, { 512 });
    int dropouts = 0, voiced = 0;
    bool started = false;
    for (std::size_t i = 0; i + 12 < hops.size(); ++i) // ignore the fade-out
    {
        if (hops[i].voiced)
        {
            started = true;
            ++voiced;
        }
        else if (started)
            ++dropouts;
    }
    INFO ("voiced hops " << voiced << ", dropouts " << dropouts);
    REQUIRE (voiced > 100);
    CHECK (dropouts == 0);
    CHECK (std::abs (fx::centsSeriesStats (voicedErrors (noisy, hops, 6)).median) <= 15.0);
}

// ----------------------------------------------------------------------------
// Correction decision

TEST_CASE ("Retune correction snaps a detuned A3 to the chromatic grid", "[retune][correction]")
{
    TuneCorrection correction;
    correction.prepare (hopSeconds48k());
    TuneCorrection::Params params;
    params.retuneMs = 0.0;
    TuneCorrection::Out out;
    for (int i = 0; i < 20; ++i)
        out = correction.update (fx::centsToHz (220.0, 35.0), true, params);
    CHECK (out.active);
    CHECK (out.targetNote == 57);
    CHECK (out.correctionCents == Catch::Approx (-35.0).margin (0.1));
    CHECK (out.ratio == Catch::Approx (std::pow (2.0, -35.0 / 1200.0)).epsilon (1.0e-6));
}

TEST_CASE ("Retune correction respects the scale", "[retune][correction]")
{
    TuneCorrection correction;
    correction.prepare (hopSeconds48k());
    TuneCorrection::Params params;
    params.rootSemitone = 0; // C minor has no A natural
    params.scale = TuneCorrection::Scale::minor;
    params.retuneMs = 0.0;
    params.maxCorrectionCents = 200.0;
    TuneCorrection::Out out;
    for (int i = 0; i < 20; ++i)
        out = correction.update (fx::centsToHz (220.0, 35.0), true, params);
    CHECK (out.targetNote == 58); // A#3
    CHECK (out.correctionCents == Catch::Approx (65.0).margin (0.1));
}

TEST_CASE ("Retune correction does not warble at a note midpoint", "[retune][correction]")
{
    TuneCorrection correction;
    correction.prepare (hopSeconds48k());
    TuneCorrection::Params params;
    params.retuneMs = 0.0;
    (void) correction.update (midiCentsToHz (5700.0), true, params);
    for (int i = 0; i < 40; ++i)
    {
        const auto out = correction.update (midiCentsToHz (i % 2 == 0 ? 5749.0 : 5751.0), true, params);
        CHECK (out.targetNote == 57);
    }
    // A committed push past the deadband does move the target.
    CHECK (correction.update (midiCentsToHz (5785.0), true, params).targetNote == 58);
}

TEST_CASE ("Retune correction holds across a short dip and clears after a gap", "[retune][correction]")
{
    const double hop = hopSeconds48k();
    TuneCorrection::Params params;
    params.retuneMs = 300.0;

    auto settled = [&] (TuneCorrection& correction)
    {
        correction.prepare (hop);
        TuneCorrection::Out out;
        for (int i = 0; i < (int) (5.0 / hop); ++i)
            out = correction.update (midiCentsToHz (5735.0), true, params);
        return out;
    };

    SECTION ("an unvoiced hop returns the held ratio")
    {
        TuneCorrection correction;
        const auto before = settled (correction);
        const auto held = correction.update (0.0, false, params);
        CHECK_FALSE (held.active);
        CHECK (held.ratio == before.ratio);
        CHECK (held.correctionCents == before.correctionCents);
        CHECK (held.targetNote == before.targetNote);
    }

    SECTION ("a 20 ms dip resumes where it left off")
    {
        TuneCorrection correction;
        const auto before = settled (correction);
        for (int i = 0; i < (int) std::ceil (0.020 / hop); ++i)
            (void) correction.update (0.0, false, params);
        const auto after = correction.update (midiCentsToHz (5735.0), true, params);
        CHECK (after.correctionCents == Catch::Approx (before.correctionCents).margin (0.5));
    }

    SECTION ("a 100 ms gap starts the next phrase from zero correction")
    {
        TuneCorrection correction;
        (void) settled (correction);
        for (int i = 0; i < (int) std::ceil (0.100 / hop); ++i)
            (void) correction.update (0.0, false, params);
        const auto after = correction.update (midiCentsToHz (5980.0), true, params);
        CHECK (after.targetNote == 60);
        CHECK (std::abs (after.correctionCents) < 2.0); // eases in from zero, not from -35
    }
}

TEST_CASE ("Retune correction speed, amount and range", "[retune][correction]")
{
    const double hop = hopSeconds48k();
    const double f0 = fx::centsToHz (220.0, 35.0);

    SECTION ("hard tune lands in one hop, a slow retune eases in")
    {
        TuneCorrection hard, slow;
        hard.prepare (hop);
        slow.prepare (hop);
        TuneCorrection::Params hardParams, slowParams;
        hardParams.retuneMs = 0.0;
        slowParams.retuneMs = 300.0;
        CHECK (hard.update (f0, true, hardParams).correctionCents < -33.0);
        const auto first = slow.update (f0, true, slowParams).correctionCents;
        CHECK (first > -2.0);
        TuneCorrection::Out out;
        for (int i = 0; i < (int) (0.3 / hop); ++i)
            out = slow.update (f0, true, slowParams);
        // One time constant in: about 63% of the way.
        CHECK (out.correctionCents == Catch::Approx (-35.0 * (1.0 - std::exp (-1.0))).margin (2.0));
    }

    SECTION ("amount scales and range caps the correction")
    {
        TuneCorrection half, capped;
        half.prepare (hop);
        capped.prepare (hop);
        TuneCorrection::Params halfParams, cappedParams;
        halfParams.retuneMs = 0.0;
        halfParams.amount = 0.5;
        cappedParams.retuneMs = 0.0;
        cappedParams.maxCorrectionCents = 20.0;
        TuneCorrection::Out a, b;
        for (int i = 0; i < 20; ++i)
        {
            a = half.update (f0, true, halfParams);
            b = capped.update (f0, true, cappedParams);
        }
        CHECK (a.correctionCents == Catch::Approx (-17.5).margin (0.1));
        CHECK (b.correctionCents == Catch::Approx (-20.0).margin (0.1));
    }
}

TEST_CASE ("Retune glide blends between snapping and easing onto a new note", "[retune][correction]")
{
    const double hop = hopSeconds48k();

    // Settle on A3 + 35 c (correction -35), then jump to C4 - 20 c (wants +20).
    auto afterNoteChange = [hop] (double glide)
    {
        TuneCorrection correction;
        correction.prepare (hop);
        TuneCorrection::Params params;
        params.retuneMs = 300.0;
        params.glide = glide;
        for (int i = 0; i < (int) (5.0 / hop); ++i)
            (void) correction.update (midiCentsToHz (5735.0), true, params);
        const auto out = correction.update (midiCentsToHz (5980.0), true, params);
        REQUIRE (out.targetNote == 60);
        return out.correctionCents;
    };

    CHECK (afterNoteChange (0.0) == Catch::Approx (20.0).margin (1.0));   // snapped
    CHECK (afterNoteChange (1.0) == Catch::Approx (-35.0).margin (1.5));  // still easing in
    CHECK (afterNoteChange (0.5) == Catch::Approx (-7.5).margin (2.0));   // half way
}

// ----------------------------------------------------------------------------
// The composed core

TEST_CASE ("Retune core pulls a detuned vowel to pitch and keeps its harmonics", "[retune][core]")
{
    const auto vowel = fx::steadyDetunedFixture (2.0);
    const double inputHz = fx::centsToHz (220.0, 35.0);
    const auto out = render (vowel.samples, vowel.sampleRate, hardChromatic(), 512);

    const int from = 48000, length = 24000; // 1.0 s .. 1.5 s
    const auto measured = fx::measurePitch (out.data() + from, length, vowel.sampleRate, 180.0, 260.0);
    REQUIRE (measured.voiced);
    INFO ("output " << measured.frequencyHz << " Hz, " << fx::hzToCents (measured.frequencyHz, 220.0) << " c from A3");
    CHECK (std::abs (fx::hzToCents (measured.frequencyHz, 220.0)) <= 5.0);

    // The engine moves the formants with the pitch, so each harmonic keeps its
    // level by harmonic number. The sine core this replaced had only a fundamental.
    for (int harmonic = 1; harmonic <= 8; ++harmonic)
    {
        const double in = fx::toneLevel (vowel.samples.data() + from, length, vowel.sampleRate, harmonic * inputHz);
        const double tuned = fx::toneLevel (out.data() + from, length, vowel.sampleRate, harmonic * measured.frequencyHz);
        INFO ("harmonic " << harmonic << ": in " << 20.0 * std::log10 (in) << " dB, out " << 20.0 * std::log10 (tuned) << " dB");
        CHECK (std::abs (20.0 * std::log10 (tuned / in)) <= 2.0);
    }
}

TEST_CASE ("Retune core delays a click by exactly its reported latency", "[retune][core]")
{
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
    {
        RetuneCore core;
        REQUIRE (core.prepare (rate));
        const int latency = core.latencySamples();
        INFO ("rate " << rate << ", latency " << latency);
        CHECK (latency > 0);
        CHECK (latency < (int) (0.005 * rate)); // low-latency design: under 5 ms

        std::vector<float> click (8000, 0.0f);
        click[1000] = 0.5f;
        auto out = click;
        core.process (out.data(), (int) out.size(), hardChromatic());
        CHECK (delayMismatches (click, out, latency) == 0);
    }
}

TEST_CASE ("Retune core passes noise and silence untouched at its latency", "[retune][core]")
{
    const auto noise = lcgNoise (48000, 0.1f);
    RetuneCore core;
    REQUIRE (core.prepare (48000.0));
    const int latency = core.latencySamples();

    const auto out = render (noise, 48000.0, hardChromatic(), 512);
    CHECK (delayMismatches (noise, out, latency) == 0);

    const std::vector<float> silence (24000, 0.0f);
    for (const float s : render (silence, 48000.0, hardChromatic(), 512))
        REQUIRE (s == 0.0f);
}

TEST_CASE ("Retune core output is bit-identical under any chunking", "[retune][core]")
{
    const auto phrase = fx::phraseFixture();
    const auto reference = render (phrase.samples, phrase.sampleRate, hardChromatic(), 4096);
    for (const int chunk : { 64, 128, 137, 512 })
    {
        const auto chunked = render (phrase.samples, phrase.sampleRate, hardChromatic(), chunk);
        REQUIRE (chunked.size() == reference.size());
        CHECK (std::memcmp (chunked.data(), reference.data(), reference.size() * sizeof (float)) == 0);
    }
    for (const float s : reference)
        REQUIRE (std::isfinite (s));
}

TEST_CASE ("Retune core retune time changes how fast the correction lands", "[retune][core]")
{
    const auto vowel = fx::steadyDetunedFixture (1.0);
    auto correctionAt = [&vowel] (float retuneMs, double seconds)
    {
        auto settings = hardChromatic();
        settings.retuneMs = retuneMs;
        std::vector<RetuneReadout> readouts;
        (void) render (vowel.samples, vowel.sampleRate, settings, 64, &readouts);
        return readouts[(std::size_t) (seconds * vowel.sampleRate / 64.0)].correctionCents;
    };

    const double hardEarly = correctionAt (RetuneCore::kHardRetuneMs, 0.2);
    const double slowEarly = correctionAt (250.0f, 0.2);
    const double slowLate = correctionAt (250.0f, 0.9);
    INFO ("hard@0.2s " << hardEarly << ", slow@0.2s " << slowEarly << ", slow@0.9s " << slowLate);
    CHECK (hardEarly < -30.0);
    CHECK (slowEarly > -25.0);
    CHECK (slowEarly < -3.0);
    CHECK (slowLate < slowEarly - 5.0);
}

TEST_CASE ("Retune core Mix and Amount at zero return the delayed input", "[retune][core]")
{
    const auto vowel = fx::steadyDetunedFixture (1.0);
    RetuneCore core;
    REQUIRE (core.prepare (vowel.sampleRate));
    const int latency = core.latencySamples();

    auto dry = hardChromatic();
    dry.mix = 0.0f;
    CHECK (delayMismatches (vowel.samples, render (vowel.samples, vowel.sampleRate, dry, 512), latency) == 0);

    auto noCorrection = hardChromatic();
    noCorrection.amount = 0.0f;
    CHECK (delayMismatches (vowel.samples, render (vowel.samples, vowel.sampleRate, noCorrection, 512), latency) == 0);
}

TEST_CASE ("Retune core reports what it hears", "[retune][core]")
{
    const auto vowel = fx::steadyDetunedFixture (1.0);
    std::vector<RetuneReadout> readouts;
    (void) render (vowel.samples, vowel.sampleRate, hardChromatic(), 512, &readouts);
    const auto& late = readouts[(std::size_t) (0.6 * vowel.sampleRate / 512.0)];
    CHECK (late.voiced);
    CHECK (std::abs (fx::hzToCents (late.inputHz, fx::centsToHz (220.0, 35.0))) <= 5.0);
    CHECK (late.targetHz == Catch::Approx (220.0).epsilon (1.0e-9));
    CHECK (late.correctionCents == Catch::Approx (-35.0).margin (5.0));
    CHECK (late.confidence > 0.8f);
}

TEST_CASE ("Retune core holds the correction through a short dropout", "[retune][core]")
{
    // vowel / unvoiced burst / vowel, with the burst shorter or longer than the
    // 60 ms hold. Releasing on the short one would blip the pitch back to
    // uncorrected and force a recentre crossfade in the middle of a note.
    auto recentresWithBurst = [] (double burstSeconds)
    {
        const double rate = 48000.0;
        auto vowel = fx::renderVocal (0.5, [] (double) { return fx::centsToHz (220.0, 35.0); });
        std::vector<float> input (vowel.samples.begin(), vowel.samples.end() - 1440); // drop the fade-out
        fx::detail::Lcg random (5);
        for (int i = 0; i < (int) (burstSeconds * rate); ++i)
            input.push_back (0.05f * (float) random.next());
        input.insert (input.end(), vowel.samples.begin() + 1440, vowel.samples.end() - 1440);

        RetuneCore core;
        REQUIRE (core.prepare (rate));
        core.process (input.data(), (int) input.size(), hardChromatic());
        return core.shifterForDiagnostics().recentreCount();
    };

    CHECK (recentresWithBurst (0.020) == 0);
    CHECK (recentresWithBurst (0.200) >= 1);
}

TEST_CASE ("Retune core look-ahead adds exactly its length to the latency", "[retune][core][lookahead]")
{
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
    {
        RetuneCore core;
        REQUIRE (core.prepare (rate));
        const int base = core.latencySamples();
        core.setLookaheadMs (RetuneCore::kMaxLookaheadMs);
        const int latency = core.latencySamples();
        INFO ("rate " << rate << ", latency " << base << " -> " << latency);
        CHECK (latency == base + (int) std::lround (RetuneCore::kMaxLookaheadMs * 0.001 * rate));
        CHECK (latency == RetuneCore::latencySamplesFor (rate, RetuneCore::kMaxLookaheadMs));
        CHECK (base == RetuneCore::latencySamplesFor (rate, 0.0f));

        // Unvoiced input is still an exact delay, now by the longer latency.
        std::vector<float> click (8000, 0.0f);
        click[1000] = 0.5f;
        auto out = click;
        core.process (out.data(), (int) out.size(), hardChromatic());
        CHECK (delayMismatches (click, out, latency) == 0);

        // Values past the top of the knob clamp to it.
        core.setLookaheadMs (500.0f);
        CHECK (core.latencySamples() == latency);
    }
}

TEST_CASE ("Retune core look-ahead tightens hard tune on a moving pitch", "[retune][core][lookahead]")
{
    // A3 wandering +/-40 cents at 3 Hz: the target stays A3, so any distance from
    // 220 Hz in the output is correction that arrived late.
    const auto wander = fx::renderVocal (2.0, [] (double t) { return fx::centsToHz (220.0, 40.0 * std::sin (fx::kTwoPi * 3.0 * t)); });

    auto residualCents = [&wander] (float lookaheadMs)
    {
        const auto out = render (wander.samples, wander.sampleRate, hardChromatic(), 512, nullptr, lookaheadMs);
        fx::VocalFixture tuned;
        tuned.samples = out;
        tuned.sampleRate = wander.sampleRate;
        std::vector<double> cents;
        const auto hops = streamFixture (tuned, { 512 });
        for (std::size_t i = 40; i + 20 < hops.size(); ++i)
            if (hops[i].voiced)
                cents.push_back (fx::hzToCents (hops[i].f0Hz, 220.0));
        REQUIRE (cents.size() > 100);
        std::vector<double> magnitudes;
        for (const double c : cents)
            magnitudes.push_back (std::abs (c));
        std::sort (magnitudes.begin(), magnitudes.end());
        return magnitudes[magnitudes.size() / 2];
    };

    const double loose = residualCents (0.0f);
    const double tight = residualCents (RetuneCore::kMaxLookaheadMs);
    INFO ("median residual: " << loose << " c without look-ahead, " << tight << " c with it");
    CHECK (loose > 3.0);          // the lag is real at the lowest latency
    CHECK (tight < 0.5 * loose);  // and look-ahead buys most of it back
    CHECK (tight <= 3.0);
}

TEST_CASE ("Retune core with look-ahead is still chunking-invariant and allocation-free", "[retune][core][lookahead]")
{
    const auto phrase = fx::phraseFixture();
    const auto reference = render (phrase.samples, phrase.sampleRate, hardChromatic(), 4096, nullptr, 12.0f);
    for (const int chunk : { 64, 137, 512 })
    {
        const auto chunked = render (phrase.samples, phrase.sampleRate, hardChromatic(), chunk, nullptr, 12.0f);
        CHECK (std::memcmp (chunked.data(), reference.data(), reference.size() * sizeof (float)) == 0);
    }

    RetuneCore core;
    REQUIRE (core.prepare (phrase.sampleRate));
    auto buffer = phrase.samples;
    const auto settings = hardChromatic();
    mosh::rtguard::setViolationHandler ([] {});
    const long before = mosh::rtguard::violationCount();
    {
        mosh::rtguard::ScopedRealtime realtime;
        core.setLookaheadMs (12.0f); // changing it on the audio thread must not allocate
        core.process (buffer.data(), 4096, settings);
        core.setLookaheadMs (0.0f);
        core.process (buffer.data() + 4096, 4096, settings);
    }
    CHECK (mosh::rtguard::violationCount() == before);
}

TEST_CASE ("Retune core never allocates while processing", "[retune][core][rtguard]")
{
    const auto phrase = fx::phraseFixture();
    RetuneCore core;
    REQUIRE (core.prepare (phrase.sampleRate));
    auto buffer = phrase.samples;
    const auto settings = hardChromatic();

    mosh::rtguard::setViolationHandler ([] {});
    const long before = mosh::rtguard::violationCount();
    {
        mosh::rtguard::ScopedRealtime realtime; // no Catch2 macros inside: they allocate
        for (std::size_t at = 0; at + 128 <= buffer.size(); at += 128)
            core.process (buffer.data() + at, 128, settings);
    }
    CHECK (mosh::rtguard::violationCount() == before);
}

// ----------------------------------------------------------------------------
// Detune (2026-12-15): a fixed shift after the correction

TEST_CASE ("Retune detune multiplies the ratio and leaves the correction alone", "[retune][correction][detune]")
{
    const double hop = hopSeconds48k();
    const double f0 = fx::centsToHz (220.0, 35.0);
    auto shiftCents = [] (const TuneCorrection::Out& out) { return 1200.0 * std::log2 (out.ratio); };

    // Voiced notes, a short dip, a change of note and a long gap, side by side with an
    // undetuned corrector: the same note, the same correction, every hop.
    for (const double detune : { -100.0, -20.0, 1.0, 100.0 })
    {
        TuneCorrection plain, tuned;
        plain.prepare (hop);
        tuned.prepare (hop);
        TuneCorrection::Params plainParams;
        plainParams.retuneMs = 60.0;
        plainParams.glide = 0.5;
        auto tunedParams = plainParams;
        tunedParams.detuneCents = detune;
        INFO ("detune " << detune);
        for (int i = 0; i < 400; ++i)
        {
            const bool voiced = ! ((i >= 100 && i < 104) || (i >= 250 && i < 290));
            const double hz = i < 180 ? f0 : midiCentsToHz (5980.0);
            const auto a = plain.update (hz, voiced, plainParams);
            const auto b = tuned.update (hz, voiced, tunedParams);
            REQUIRE (b.correctionCents == a.correctionCents);
            REQUIRE (b.targetNote == a.targetNote);
            REQUIRE (b.active == a.active);
            REQUIRE (b.holding == a.holding);
            REQUIRE (shiftCents (b) == Catch::Approx (shiftCents (a) + detune).margin (1.0e-6));
        }
    }
}

TEST_CASE ("Retune detune acts on the next hop, with no easing", "[retune][correction][detune]")
{
    const double hop = hopSeconds48k();
    const double f0 = fx::centsToHz (220.0, 35.0);
    auto shiftCents = [] (const TuneCorrection::Out& out) { return 1200.0 * std::log2 (out.ratio); };
    TuneCorrection correction;
    correction.prepare (hop);
    TuneCorrection::Params params;
    params.retuneMs = 250.0;   // the slowest retune: an eased-in detune would show
    params.amount = 0.0;       // no correction, so the ratio is the detune alone
    params.glide = 1.0;

    params.detuneCents = -20.0;
    CHECK (shiftCents (correction.update (f0, true, params)) == Catch::Approx (-20.0).margin (1.0e-9));   // first hop of a phrase
    for (int i = 0; i < 50; ++i)
        (void) correction.update (f0, true, params);
    params.detuneCents = 35.0;                                                                             // moved while a note is held
    CHECK (shiftCents (correction.update (f0, true, params)) == Catch::Approx (35.0).margin (1.0e-9));
    params.detuneCents = -100.0;                                                                           // moved inside a short dip
    CHECK (shiftCents (correction.update (0.0, false, params)) == Catch::Approx (-100.0).margin (1.0e-9));
    for (int i = 0; i < (int) std::ceil (0.200 / hop); ++i)
        (void) correction.update (0.0, false, params);
    CHECK (shiftCents (correction.update (f0, true, params)) == Catch::Approx (-100.0).margin (1.0e-9));   // first hop after a gap

    // Before any note there is nothing to detune.
    TuneCorrection fresh;
    fresh.prepare (hop);
    CHECK (fresh.update (0.0, false, params).ratio == 1.0);
}

TEST_CASE ("Retune core: a C detuned by N cents comes out N cents from where it would be", "[retune][core][detune]")
{
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
    {
        const double c4 = midiCentsToHz (6000.0);
        // Sung 35 cents sharp of C4. Amount 1 pulls it to C4; Amount 0 leaves it 35 sharp.
        const auto sung = fx::renderVocal (1.2, [c4] (double) { return fx::centsToHz (c4, 35.0); }, -1000.0, rate);
        for (const float amount : { 1.0f, 0.0f })
            for (const float detune : { -100.0f, -20.0f, -1.0f, 0.0f, 20.0f, 63.0f, 100.0f })
            {
                auto settings = hardChromatic();
                settings.amount = amount;
                settings.detuneCents = detune;
                const auto out = render (sung.samples, rate, settings, 512);
                const int from = (int) (0.5 * rate), length = (int) (0.5 * rate);
                const auto measured = fx::measurePitch (out.data() + from, length, rate, 200.0, 340.0);
                REQUIRE (measured.voiced);
                const double wanted = (amount > 0.0f ? 0.0 : 35.0) + detune;
                INFO ("rate " << rate << ", amount " << amount << ", detune " << detune << ": "
                              << fx::hzToCents (measured.frequencyHz, c4) << " c from C4, wanted " << wanted);
                CHECK (std::abs (fx::hzToCents (measured.frequencyHz, c4) - wanted) <= 3.0);
            }
    }
}

TEST_CASE ("Retune core detune 0 is the engine without a detune, and the latency never changes", "[retune][core][detune]")
{
    // The identity against the code before the control existed was checked once on real and
    // synthetic voices (docs/AUTOTUNE-SCOPE-2026-10-01.md section 6). What can be pinned
    // here: at 0 with no correction the output is still the delayed input, bit for bit, so
    // 0 adds no resampling; and a detuned core reports the same latency.
    const auto phrase = fx::phraseFixture();
    RetuneCore core;
    REQUIRE (core.prepare (phrase.sampleRate));
    const int latency = core.latencySamples();
    auto settings = hardChromatic();
    settings.amount = 0.0f;
    settings.detuneCents = 0.0f;
    CHECK (delayMismatches (phrase.samples, render (phrase.samples, phrase.sampleRate, settings, 512), latency) == 0);

    settings.detuneCents = -20.0f;
    const auto detuned = render (phrase.samples, phrase.sampleRate, settings, 512);
    CHECK (delayMismatches (phrase.samples, detuned, latency) > 1000);   // the voice did move...
    auto buffer = phrase.samples;
    core.process (buffer.data(), (int) buffer.size(), settings);
    CHECK (core.latencySamples() == latency);                           // ...and not in time
}

TEST_CASE ("Retune core detune leaves breath and consonants alone and blends under Mix", "[retune][core][detune]")
{
    auto settings = hardChromatic();
    settings.detuneCents = -20.0f;
    RetuneCore core;
    REQUIRE (core.prepare (48000.0));
    const int latency = core.latencySamples();

    const auto noise = lcgNoise (48000, 0.1f);
    CHECK (delayMismatches (noise, render (noise, 48000.0, settings, 512), latency) == 0);

    // Mix blends the detuned voice with the delayed dry one, sample by sample.
    const auto vowel = fx::steadyDetunedFixture (1.0);
    const auto wet = render (vowel.samples, 48000.0, settings, 512);
    auto half = settings;
    half.mix = 0.5f;
    const auto mixed = render (vowel.samples, 48000.0, half, 512);
    double worst = 0.0;
    for (std::size_t i = 24000; i < mixed.size(); ++i)
        worst = std::max (worst, (double) std::abs (mixed[i] - 0.5f * (wet[i] + vowel.samples[i - (std::size_t) latency])));
    CHECK (worst < 1.0e-5);
}

TEST_CASE ("Retune core keeps the note it names while detuned", "[retune][core][detune]")
{
    const auto vowel = fx::steadyDetunedFixture (1.0);
    for (const float detune : { -100.0f, 100.0f })
    {
        auto settings = hardChromatic();
        settings.detuneCents = detune;
        std::vector<RetuneReadout> readouts;
        (void) render (vowel.samples, vowel.sampleRate, settings, 512, &readouts);
        const auto& late = readouts[(std::size_t) (0.6 * vowel.sampleRate / 512.0)];
        CHECK (late.voiced);
        CHECK (late.targetHz == Catch::Approx (220.0).epsilon (1.0e-9));     // A3, not G#3 or A#3
        CHECK (late.correctionCents == Catch::Approx (-35.0).margin (5.0));  // the correction alone
    }
}

TEST_CASE ("Retune core applies the whole detune at its ends, on top of the correction", "[retune][core][detune]")
{
    // Range can ask for 300 cents and Detune for 100 more: exactly the shifter's 4 semitones.
    CHECK (300.0 + RetuneCore::kMaxDetuneCents <= 400.0);

    const auto appliedCents = [] (const RetuneCore& core) { return 1200.0 * std::log2 (core.shifterForDiagnostics().currentRatio()); };
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
    {
        INFO ("rate " << rate);
        auto settings = hardChromatic();
        settings.maxCorrectionCents = 300.0f;

        // A held note 35 cents off: what the shifter runs at is the correction plus ALL of
        // the detune. A detune cut short (by the shifter's own clamp, say) would not add up.
        const auto vowel = fx::renderVocal (1.0, [] (double) { return fx::centsToHz (220.0, 35.0); }, -1000.0, rate);
        for (const float detune : { RetuneCore::kMaxDetuneCents, -RetuneCore::kMaxDetuneCents })
        {
            RetuneCore core;
            REQUIRE (core.prepare (rate));
            settings.detuneCents = detune;
            auto buffer = vowel.samples;
            const auto readout = core.process (buffer.data(), (int) buffer.size() / 2, settings);
            REQUIRE (readout.voiced);
            CHECK (readout.correctionCents == Catch::Approx (-35.0).margin (5.0));
            CHECK (appliedCents (core) == Catch::Approx (readout.correctionCents + (double) detune).margin (1.0));
            CHECK (core.shifterForDiagnostics().guardTrips() == 0);
        }

        // A slide through an octave and a half, snapped to a scale, with the detune flipping
        // ends while the voice runs. (Through the core a correction stays under about 130
        // cents, because the nearest note of a scale is never further: the 400-cent end is
        // the next test.)
        const auto slide = fx::renderVocal (2.0, [] (double t) { return fx::centsToHz (130.81, 900.0 * t); }, -1000.0, rate);
        RetuneCore core;
        REQUIRE (core.prepare (rate));
        settings.scale = 1;
        auto buffer = slide.samples;
        int block = 0;
        for (std::size_t at = 0; at + 256 <= buffer.size(); at += 256)
        {
            settings.detuneCents = (block++ / 20) % 2 == 0 ? 100.0f : -100.0f;
            core.process (buffer.data() + at, 256, settings);
        }
        CHECK (core.shifterForDiagnostics().guardTrips() == 0);
        for (const float s : buffer)
            REQUIRE (std::isfinite (s));

        // Out-of-range settings are held to the same ends.
        settings.detuneCents = 5000.0f;
        auto wild = slide.samples;
        RetuneCore other;
        REQUIRE (other.prepare (rate));
        other.process (wild.data(), (int) wild.size(), settings);
        settings.detuneCents = 100.0f;
        const auto limit = render (slide.samples, rate, settings, 4096);
        CHECK (std::memcmp (wild.data(), limit.data(), limit.size() * sizeof (float)) == 0);
    }
}

TEST_CASE ("A full Range and a full Detune together are exactly what the shifter can do", "[retune][core][shifter][detune]")
{
    // A voice 300 cents from the note it is held to. The core's own hysteresis lets go long
    // before that, so the decision is driven directly, with one that does not.
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
        for (const double side : { 1.0, -1.0 })
        {
            INFO ("rate " << rate << ", side " << side);
            const double hop = 0.005;
            TuneCorrection correction;
            correction.prepare (hop);
            TuneCorrection::Params params;
            params.retuneMs = 0.0;
            params.hysteresisCents = 1000.0;
            params.maxCorrectionCents = 300.0;
            params.detuneCents = side * (double) RetuneCore::kMaxDetuneCents;
            (void) correction.update (220.0, true, params);
            const double hz = fx::centsToHz (220.0, -side * 300.0);
            const auto out = correction.update (hz, true, params);
            REQUIRE (out.targetNote == 57);
            REQUIRE (out.correctionCents == Catch::Approx (side * 300.0).margin (3.0));

            SpliceShifter shifter;
            shifter.prepare (rate);
            auto voice = fx::renderVocal (1.0, [hz] (double) { return hz; }, -1000.0, rate).samples;
            const int block = (int) (hop * rate);
            auto ratio = out.ratio;
            for (std::size_t at = 0; at + (std::size_t) block <= voice.size(); at += (std::size_t) block)
            {
                ratio = correction.update (hz, true, params).ratio;
                shifter.setTarget (rate / hz, ratio);
                shifter.process (voice.data() + at, voice.data() + at, block);
            }
            CHECK (1200.0 * std::log2 (ratio) == Catch::Approx (side * 400.0).margin (1.0e-6));
            CHECK (shifter.currentRatio() == Catch::Approx (ratio).epsilon (1.0e-9));   // not cut short
            CHECK (shifter.guardTrips() == 0);
            for (const float s : voice)
                REQUIRE (std::isfinite (s));
        }
}

TEST_CASE ("Retune core detune: any chunking, no allocation, and a held note moves at once", "[retune][core][detune][rtguard]")
{
    const auto phrase = fx::phraseFixture();
    auto settings = hardChromatic();
    settings.detuneCents = 37.0f;
    const auto reference = render (phrase.samples, phrase.sampleRate, settings, 4096);
    for (const int chunk : { 64, 137, 512 })
    {
        const auto chunked = render (phrase.samples, phrase.sampleRate, settings, chunk);
        CHECK (std::memcmp (chunked.data(), reference.data(), reference.size() * sizeof (float)) == 0);
    }

    // Held vowel, 0 then -50 at 0.6 s, with the slowest retune: 30 ms later it is there.
    const auto vowel = fx::steadyDetunedFixture (1.2);
    auto slow = hardChromatic();
    slow.amount = 0.0f;
    slow.retuneMs = 250.0f;
    RetuneCore core;
    REQUIRE (core.prepare (48000.0));
    auto buffer = vowel.samples;
    const int change = 28800;
    mosh::rtguard::setViolationHandler ([] {});
    const long before = mosh::rtguard::violationCount();
    {
        mosh::rtguard::ScopedRealtime realtime;
        core.process (buffer.data(), change, slow);
        slow.detuneCents = -50.0f;
        core.process (buffer.data() + change, (int) buffer.size() - change, slow);
    }
    CHECK (mosh::rtguard::violationCount() == before);
    const auto sungAt = fx::measurePitch (buffer.data() + change - 9600, 9600, 48000.0, 180.0, 260.0);
    const auto movedTo = fx::measurePitch (buffer.data() + change + 1440, 9600, 48000.0, 180.0, 260.0);
    REQUIRE (sungAt.voiced);
    REQUIRE (movedTo.voiced);
    CHECK (fx::hzToCents (movedTo.frequencyHz, sungAt.frequencyHz) == Catch::Approx (-50.0).margin (3.0));
}
