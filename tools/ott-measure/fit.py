#!/usr/bin/env python3
"""Fit a multiband-compressor model to MoshOttMeasure's reference file.

    python3 tools/ott-measure/fit.py tests/fixtures/ott/reference-48k.json \
        --out tests/fixtures/ott/law-points.json

Reads the measurements `MoshOttMeasure measure` wrote, fits the constants of the model
below, prints how far the fitted model is from every measurement, and writes the model
and a table of gain-law points. Needs numpy and scipy. It never touches the plugin: it
works from the numbers in the reference file alone.

The model (one instance for both channels):

    in gain -> x pre(d) -> crossover -> per band: detector -> gain law -> x gain
            -> x makeup_b(d) -> x band gain -> sum -> out gain

    d            Depth, 0..1
    pre(d)       1 + d * (10^(preDb/20) - 1)              (an amplitude blend)
    makeup_b(d)  1 + d * (10^(makeupDb[b]/20) - 1)        (an amplitude blend)
    crossover    low  = LP(f1)            LP/HP are 4th-order Linkwitz-Riley
                 mid  = LP(f2) HP(f1)
                 high = HP(f2) (LP(f1) + HP(f1))
    detector     p1 = one-pole (tau1) of the mean over channels of the pre-gained band
                      signal squared
                 p2 = max(p1, p2 falling at relDbPerMs[b] * 100 / Time% dB per ms)
                 level = 10 log10(2 p2): a steady sine reads as its peak in dBFS
    gain law     up   = Upwd/100 * upSlope * max(0, upThr - level)
                 down = -min(1, Dnwd/100) * dnSlope[b] * max(0, level - dnThr)
                 dynamic gain = clamp(d * (up + down), floorDb, ceilDb)   in dB
                 both thresholds move by thrDbPerPct * (Thresh% - 100)
    audio        is delayed by `latencySamples` (the latency the plugin reports) before
                 the gain multiplies it; the detector reads the undelayed band, so the
                 gain leads the audio by that much. Mosh OTT does the same since
                 2026-12-14 (a 2-sample ring per channel and band); the transients check
                 compares the sample peaks of drum hits, which that lookahead decides
"""

import argparse
import copy
import json
import sys

import numpy as np
from scipy import optimize, signal

FS = 48000.0
BANDS = ["low", "mid", "high"]

SEED = dict(
    f1=88.3, f2=2500.0, preDb=3.64, makeupDb=[10.3, 5.7, 10.3],
    tau1Ms=[10.0, 10.0, 10.0], relDbPerMs=[0.134, 0.134, 0.286],
    upThr=[-40.8, -41.8, -40.8], dnThr=[-33.8, -30.2, -35.5],
    upSlope=[0.75, 0.75, 0.75], dnSlope=[0.99, 0.99, 0.99],
    ceilDb=36.0, floorDb=-40.0, thrDbPerPct=0.24, latencySamples=2,
)


# ── The model ────────────────────────────────────────────────────────────────
def lr4(fc, kind):
    sos = signal.butter(2, fc, kind, fs=FS, output="sos")
    return np.vstack([sos, sos])


def law(level, b, K, P):
    """Dynamic gain in dB for a detector level in dB (band b)."""
    d = K["depthPct"] / 100.0
    shift = (K["threshPct"][b] - 100.0) * P["thrDbPerPct"]
    up = K["upPct"] / 100.0 * P["upSlope"][b] * np.maximum(0.0, P["upThr"][b] + shift - level)
    dn = -min(1.0, K["dnPct"] / 100.0) * P["dnSlope"][b] * np.maximum(0.0, level - (P["dnThr"][b] + shift))
    return np.clip(d * (up + dn), P["floorDb"], P["ceilDb"])


def knobs(**kw):
    k = dict(depthPct=100.0, timePct=100.0, inGainDb=0.0, outGainDb=0.0, threshPct=[100.0] * 3,
             bandGainDb=[0.0] * 3, upPct=100.0, dnPct=100.0)
    k.update(kw)
    return k


def amp(db):
    return 0.0 if db <= -190.0 else 10.0 ** (db / 20.0)


def simulate(x, K, P, want_gain=False):
    """x: (n, 2). Returns the output, and with want_gain the dynamic gain in dB per band
    as the detector produced it (not delayed)."""
    x = np.asarray(x, dtype=np.float64)
    d = K["depthPct"] / 100.0
    pre = 1.0 + d * (amp(P["preDb"]) - 1.0)
    xin = x * amp(K["inGainDb"]) * pre
    lp1 = signal.sosfilt(lr4(P["f1"], "low"), xin, axis=0)
    hp1 = signal.sosfilt(lr4(P["f1"], "high"), xin, axis=0)
    bands = [lp1,
             signal.sosfilt(lr4(P["f2"], "low"), hp1, axis=0),
             signal.sosfilt(lr4(P["f2"], "high"), lp1 + hp1, axis=0)]
    delay = int(P["latencySamples"])
    n = np.arange(len(xin))
    out = np.zeros_like(xin)
    gains = []
    for b, band in enumerate(bands):
        p = np.mean(band ** 2, axis=1)
        a = np.exp(-1.0 / (P["tau1Ms"][b] * 1e-3 * FS))
        p1 = signal.lfilter([1.0 - a], [1.0, -a], p)
        lp = 10.0 * np.log10(np.maximum(p1, 1e-30))
        fall = P["relDbPerMs"][b] * (100.0 / max(K["timePct"], 1e-3)) * 1000.0 / FS    # dB per sample
        level = np.maximum.accumulate(lp + fall * n) - fall * n + 10.0 * np.log10(2.0)
        dyn = law(level, b, K, P)
        gains.append(dyn)
        g = 10.0 ** (dyn / 20.0) * (1.0 + d * (amp(P["makeupDb"][b]) - 1.0)) * amp(K["bandGainDb"][b])
        delayed = np.vstack([np.zeros((delay, band.shape[1])), band[:len(band) - delay]])
        out += delayed * g[:, None]
    out *= amp(K["outGainDb"])
    return (out, gains) if want_gain else out


# ── The tool's stimuli and analysis, mirrored ────────────────────────────────
def whole_cycles(hz, count):
    period = FS / hz
    return int(round(max(1.0, np.floor(count / period)) * period))


def tone_segments(hz, segments):
    parts, starts, phase, pos = [], [], 0.0, 0
    for level, seconds in segments:
        starts.append(pos)
        n = whole_cycles(hz, int(seconds * FS))
        parts.append(amp(level) * np.sin(phase + 2 * np.pi * hz / FS * np.arange(n)))
        phase = (phase + 2 * np.pi * hz / FS * n) % (2 * np.pi)
        pos += n
    return np.concatenate(parts), starts


def model_static_curve(curve, P, levels, hold=0.4):
    K, tones, out = curve["knobs"], curve["toneHz"], []
    n = int(hold * FS)
    idx = np.arange(n)
    for level in levels:
        x = sum(amp(level) / len(tones) * np.sin(2 * np.pi * hz / FS * idx) for hz in tones)
        y = simulate(np.c_[x, x], K, P)[:, 0]
        e_out = e_in = 0.0
        for hz in tones:
            m = whole_cycles(hz, int(0.15 * FS))
            ph = np.exp(1j * 2 * np.pi * hz / FS * idx[n - m:])
            e_out += abs(np.sum(y[n - m:] * ph)) ** 2
            e_in += abs(np.sum(x[n - m:] * ph)) ** 2
        out.append(10 * np.log10(max(e_out, 1e-30) / max(e_in, 1e-30)))
    return np.array(out)


def isolate(K, b):
    K = copy.deepcopy(K)
    K["bandGainDb"] = [0.0 if i == b else -200.0 for i in range(3)]
    return K


def model_step(case, P):
    """The gain trace the tool would have stored for this step case, from the model."""
    b = BANDS.index(case["band"])
    T = case["timePct"]
    scale = max(0.25, T / 100.0)
    settle, window = 2.0 + 3.0 * scale, 0.5 + 3.0 * scale
    up, dn = {"downward": (0, 100), "upward": (100, 0), "both": (100, 100)}[case["kind"]]
    x, starts = tone_segments(case["toneHz"], [(case["fromDb"], settle), (case["toDb"], window), (case["fromDb"], window)])
    K = isolate(knobs(timePct=T, upPct=up, dnPct=dn), b)
    _, gains = simulate(np.c_[x, x], K, P, want_gain=True)
    ref = simulate(np.c_[x, x], dict(K, upPct=0.0, dnPct=0.0), P)[:, 0]
    trace = np.full(len(x), np.nan)
    for s0, s1 in zip(starts, starts[1:] + [len(x)]):
        settled = np.abs(ref[s0 + (s1 - s0) // 2:s1]).max()
        ok = (np.abs(ref[s0:s1]) > 0.4 * settled) & (np.abs(ref[s0:s1]) > 1e-9)
        seg = gains[b][s0:s1].copy()
        seg[~ok] = np.nan
        trace[s0:s1] = seg
    result = []
    for which, at in (("there", starts[1]), ("back", starts[2])):
        t = np.array(case[which]["tMs"])
        measured = np.array([np.nan if v is None else v for v in case[which]["gainDb"]])
        modelled = []
        for tt in t:
            centre, half = at + tt * FS / 1000.0, max(2.0, 0.03 * tt * FS / 1000.0)
            lo = int(min(max(centre - half, 0), len(trace)))
            hi = int(min(max(centre + half + 1.0, 0), len(trace)))
            v = np.sort(trace[lo:hi][np.isfinite(trace[lo:hi])])
            modelled.append(v[len(v) // 2] if len(v) else np.nan)
        result.append((which, t, measured, np.array(modelled)))
    return result


class Rng:
    def __init__(self, seed):
        self.s = seed

    def next(self):
        m = (1 << 64) - 1
        s = self.s
        s ^= s >> 12
        s ^= (s << 25) & m
        s ^= s >> 27
        self.s = s
        return ((s * 0x2545F4914F6CDD1D & m) >> 11) / float(1 << 52) - 1.0


def program_stimulus(which):
    n = int(4.0 * FS)
    left, right = np.zeros(n), np.zeros(n)
    if which == 0:
        for chan, seed in ((left, 0x9E3779B97F4A7C15), (right, 0xD1B54A32D192ED03)):
            rng, b0, b1, b2, gate = Rng(seed), 0.0, 0.0, 0.0, 0.0
            for i in range(n):
                w = rng.next()
                b0 = 0.99765 * b0 + w * 0.0990460
                b1 = 0.96300 * b1 + w * 0.2965164
                b2 = 0.57000 * b2 + w * 1.0526913
                gate += ((1.0 if (i / FS) % 0.5 < 0.3 else 0.0316) - gate) * 0.01
                chan[i] = np.float32(0.08 * gate * (b0 + b1 + b2 + w * 0.1848))
    elif which == 1:
        rng = Rng(0x2545F4914F6CDD1D)
        for i in range(n):
            swell = 0.5 - 0.5 * np.cos(2 * np.pi * 3.0 * i / FS)
            left[i] = right[i] = np.float32(0.25 * swell * swell * rng.next())
    else:
        rng, phase, last = Rng(0x853C49E6748FEA9B), 0.0, 0.0
        for i in range(n):
            t = i / FS
            tk, tt = t % 0.5, (t + 0.25) % 0.5
            if tk < 1.0 / FS:
                phase = 0.0
            phase += 2 * np.pi * (45.0 + 115.0 * np.exp(-tk / 0.03)) / FS
            w = rng.next()
            tick = 0.1 * (w - last) * np.exp(-tt / 0.02)
            last = w
            left[i] = right[i] = np.float32(0.8 * np.exp(-tk / 0.15) * np.sin(phase) + tick)
    return np.c_[left, right]


def third_octaves(x, centres):
    n = 1
    while n < len(x):
        n <<= 1
    spec = np.abs(np.fft.rfft(x, n)) ** 2
    out = []
    for fc in centres:
        lo = int(np.ceil(fc * 2 ** (-1 / 6) * n / FS))
        hi = int(np.floor(fc * 2 ** (1 / 6) * n / FS))
        out.append(10 * np.log10(max(2.0 * spec[lo:hi + 1].sum() / (n * len(x)), 1e-20)))
    return np.array(out)


def envelope(x):
    hop = int(0.05 * FS)
    return np.array([max(-120.0, 10 * np.log10(max(np.mean(x[i:i + hop] ** 2), 1e-24))) for i in range(0, len(x) - hop + 1, hop)])


# ── Fits ─────────────────────────────────────────────────────────────────────
def band_response(mode, name):
    return 10 ** (np.array(mode[name]["magDb"]) / 20) * np.exp(1j * np.array(mode[name]["phaseRad"]))


def fit_crossover(ref, P, report):
    hz = np.array(ref["crossover"]["hz"])
    w = 2 * np.pi * hz / FS

    def resp(fc, kind):
        b, a = signal.butter(2, fc, kind, fs=FS)
        return signal.freqz(b, a, w)[1] ** 2

    for mode_name in ("cleanOff", "cleanOn"):
        mode = ref["crossover"][mode_name]
        low, mid, high = (band_response(mode, n) for n in BANDS)
        freqs = []
        for band, kind, seed in ((low, "low", 90.0), (high, "high", 2500.0)):
            flat = np.abs(band[0] if kind == "low" else band[-1])
            sel = np.abs(band) / flat > 1e-3
            cost = lambda fc: np.mean((20 * np.log10(np.abs(resp(fc[0], kind))[sel]) - 20 * np.log10(np.abs(band[sel]) / flat)) ** 2)
            freqs.append(float(optimize.minimize(cost, [seed], method="Nelder-Mead", options=dict(xatol=1e-3, fatol=1e-10)).x[0]))
        f1, f2 = freqs
        delay = np.exp(-1j * P["latencySamples"] * w)
        models = [resp(f1, "low"), resp(f1, "high") * resp(f2, "low"), resp(f2, "high") * (resp(f1, "low") + resp(f1, "high"))]
        errs = []
        for band, model in zip((low, mid, high), models):
            scale = np.abs(band).max() / np.abs(model).max()
            errs.append(float(np.abs(band / scale - delay * model).max()))
        sum0 = band_response(mode, "sumDepth0")
        errs.append(float(np.abs(sum0 - delay * sum(models)).max()))
        report["crossover/" + mode_name] = dict(f1Hz=round(f1, 2), f2Hz=round(f2, 2),
                                                worstComplexError=dict(low=round(errs[0], 5), mid=round(errs[1], 5), high=round(errs[2], 5), sumAtDepth0=round(errs[3], 5)),
                                                sumAtDepth0RippleDb=round(float(20 * np.log10(np.abs(sum0).max() / np.abs(sum0).min())), 4))
        if mode_name == "cleanOff":
            P["f1"], P["f2"] = round(f1, 2), round(f2, 2)


def fit_depth_law(ref, P, report):
    g = ref["gains"]
    depth = np.array(g["makeupDepthPct"]) / 100.0
    measured = np.array([g["makeupDb_" + b] for b in BANDS])
    measured = measured - measured[:, [0]]       # Depth 0 is the band filter at the tone alone

    def model(p):
        return np.array([20 * np.log10((1 + depth * (amp(p[0]) - 1)) * (1 + depth * (amp(p[1 + b]) - 1))) for b in range(3)])

    r = optimize.least_squares(lambda p: (model(p) - measured).ravel(), [P["preDb"]] + P["makeupDb"])
    P["preDb"] = round(float(r.x[0]), 3)
    P["makeupDb"] = [round(float(v), 3) for v in r.x[1:]]
    total = measured[:, -1]
    report["depthLaw"] = dict(
        worstErrorDb=round(float(np.abs(model(r.x) - measured).max()), 4),
        worstErrorIfDbLinear=round(float(np.abs(np.outer(total, depth) - measured).max()), 3),
        worstErrorIfOneAmplitudeBlend=round(float(np.abs(20 * np.log10(1 + np.outer(10 ** (total / 20) - 1, depth)) - measured).max()), 3))


def fit_static(ref, P, report):
    st = ref["static"]
    levels = np.array(st["levelsDb"])
    curves = {c["id"]: c for c in st["curves"]}
    for b, name in enumerate(BANDS):
        # Slopes from the straight parts of the up-only and down-only curves.
        up = np.array(curves[name + "/depth100/up100/dn0"]["gainDb"])
        dn = np.array(curves[name + "/depth100/up0/dn100"]["gainDb"])
        flat = dn[0]
        sel = (up > flat + 3.0) & (up < flat + 33.0)
        P["upSlope"][b] = round(float(-np.polyfit(levels[sel], up[sel], 1)[0]), 4)
        sel = (dn < flat - 3.0) & (dn > flat - 37.0)
        P["dnSlope"][b] = round(float(-np.polyfit(levels[sel], dn[sel], 1)[0]), 4)
        both = curves[name + "/depth100/up100/dn100"]
        gain = np.array(both["gainDb"])
        sel = (levels >= -60) & (levels <= -20)

        def cost(p):
            Q = copy.deepcopy(P)
            Q["upThr"][b], Q["dnThr"][b] = p
            return model_static_curve(both, Q, levels[sel]) - gain[sel]

        r = optimize.least_squares(cost, [P["upThr"][b], P["dnThr"][b]], diff_step=1e-3)
        P["upThr"][b], P["dnThr"][b] = (round(float(v), 3) for v in r.x)
    deep_up = np.array(curves["mid/deep/depth100/thresh200"]["gainDb"])
    deep_dn = np.array(curves["mid/deep/depth100/thresh0"]["gainDb"])
    flat = np.array(curves["mid/depth100/up0/dn0"]["gainDb"])[0]
    P["ceilDb"] = round(float(deep_up.max() - flat), 2)
    P["floorDb"] = round(float(deep_dn.min() - flat), 2)
    # Threshold knob: the down knee of the mid band at 0 % and 200 %.
    def knee(curve_id):
        c = curves[curve_id]
        g = np.array(c["gainDb"])
        sel = (g < flat - 3.0) & (g > flat - 30.0)
        slope, icpt = np.polyfit(levels[sel], g[sel], 1)
        return (flat - icpt) / slope
    P["thrDbPerPct"] = round(float((knee("mid/thresh200") - knee("mid/thresh0")) / 200.0), 4)


def fit_timing(ref, P, report):
    cases = ref["steps"]["cases"]

    def residual(Q, band, times):
        out = []
        for c in cases:
            if c["band"] == band and c["timePct"] in times:
                for _, _, measured, modelled in model_step(c, Q):
                    ok = np.isfinite(measured) & np.isfinite(modelled)
                    out.append((modelled - measured)[ok])
        return np.concatenate(out) if out else np.array([])

    timing = {}
    for b, band in enumerate(BANDS):
        def cost(p):
            Q = copy.deepcopy(P)
            Q["tau1Ms"][b], Q["relDbPerMs"][b] = p
            return residual(Q, band, (10.0, 100.0))

        r = optimize.least_squares(cost, [P["tau1Ms"][b], P["relDbPerMs"][b]], diff_step=1e-3)
        P["tau1Ms"][b] = round(float(r.x[0]), 2)
        P["relDbPerMs"][b] = round(float(r.x[1]), 4)
        entry = {}
        for label, times in (("fittedOnTime10And100", (10.0, 100.0)), ("time25", (25.0,)), ("time400", (400.0,)), ("time1000", (1000.0,)), ("time0", (0.0,))):
            e = residual(P, band, times)
            if len(e):
                entry[label] = dict(rmsDb=round(float(np.sqrt(np.mean(e ** 2))), 3), worstDb=round(float(np.abs(e).max()), 3))
        timing[band] = entry
    report["gainTraces"] = timing


# ── Checks of the fitted model against everything measured ───────────────────
def check_static(ref, P, report):
    st = ref["static"]
    groups = {}
    for c in st["curves"]:
        levels = np.array(c.get("levelsDb", st["levelsDb"]))
        gain = np.array(c["gainDb"])
        sel = np.arange(0, len(levels), max(1, len(levels) // 34))
        hold = 0.4 * max(1.0, c["knobs"]["timePct"] / 100.0)
        err = np.abs(model_static_curve(c, P, levels[sel], hold) - gain[sel])
        parts = c["id"].split("/")
        key = "all bands" if parts[0] == "all" else ("two tones" if "twoTone" in c["id"] else "one band")
        worst = groups.setdefault(key, dict(curves=0, worstDb=0.0, where=""))
        worst["curves"] += 1
        if err.max() > worst["worstDb"]:
            worst["worstDb"] = round(float(err.max()), 4)
            worst["where"] = "%s at %g dB" % (c["id"], levels[sel][int(err.argmax())])
    report["staticCurves"] = groups


def check_link(ref, P, report):
    worst = 0.0
    n = int(0.6 * FS)
    tone = np.sin(2 * np.pi * 500.0 / FS * np.arange(n))
    m = whole_cycles(500.0, int(0.15 * FS))
    ph = np.exp(1j * 2 * np.pi * 500.0 / FS * np.arange(n - m, n))
    for c in ref["link"]["cases"]:
        up, dn = (0.0, 100.0) if c["id"].startswith("down") else (100.0, 0.0)
        aL, aR = amp(c["leftDb"]), amp(c["rightDb"]) * (-1.0 if c["rightInverted"] else 1.0)
        y = simulate(np.c_[aL * tone, aR * tone], isolate(knobs(upPct=up, dnPct=dn), 1), P)
        for chan, a, key in ((0, aL, "leftGainDb"), (1, aR, "rightGainDb")):
            if c[key] is not None:
                got = 20 * np.log10(abs(np.sum(y[n - m:, chan] * ph)) * 2 / m / abs(a))
                worst = max(worst, abs(got - c[key]))
    report["stereoLink"] = dict(worstDb=round(float(worst), 4))


def check_positions(ref, P, report):
    g = ref["gains"]
    levels = np.array(g["positionLevelsDb"])[::3]
    base = isolate(knobs(), 1)
    worst = {}
    for key, change in (("positionBase", {}), ("positionIn6", dict(inGainDb=6.0)), ("positionOut6", dict(outGainDb=6.0))):
        K = dict(base, **change)
        got = model_static_curve(dict(knobs=K, toneHz=[500.0]), P, levels)
        worst[key] = round(float(np.abs(got - np.array(g[key])[::3]).max()), 4)
    K = copy.deepcopy(base)
    K["bandGainDb"][1] = 6.0
    got = model_static_curve(dict(knobs=K, toneHz=[500.0]), P, levels)
    worst["positionBand6"] = round(float(np.abs(got - np.array(g["positionBand6"])[::3]).max()), 4)
    report["gainPositions"] = worst


def check_program(ref, P, report):
    prog = ref["program"]
    centres = np.array(prog["thirdOctaveHz"])
    names = ["pinkBursts", "amNoise", "kicks"]
    stimuli = {}
    out = {}
    for c in prog["cases"]:
        name, depth = c["id"].split("/depth")
        if name not in stimuli:
            stimuli[name] = program_stimulus(names.index(name))
        y = simulate(stimuli[name], knobs(depthPct=float(depth)), P)[:, 0]
        ref_bands = np.array(c["thirdOctaveDb"])
        sel = ref_bands > ref_bands.max() - 60.0
        env_err = envelope(y) - np.array(c["envelopeDb"])
        entry = dict(
            thirdOctaveWorstDb=round(float(np.abs(third_octaves(y, centres) - ref_bands)[sel].max()), 3),
            envelopeRmsDb=round(float(np.sqrt(np.mean(env_err ** 2))), 3),
            envelopeWorstDb=round(float(np.abs(env_err).max()), 3))
        if "peak" in c:
            entry["samplePeakErrorDb"] = round(float(db(np.abs(y).max()) - db(c["peak"])), 3)
        out[c["id"]] = entry
    report["programMaterial"] = out


# ── Transients (tools/ott-measure/TransientStimuli.h, the same samples) ──────
HIT_NAMES = ["kick", "snare", "clap", "hihat"]
HITS, HIT_SPACING, FIRST_HIT, ONSET_MS = 4, 0.6, 4801, 6.0


def db(a):
    return 20.0 * np.log10(max(float(a), 1e-12))


def hit_onsets():
    return [FIRST_HIT + int(round(h * HIT_SPACING * FS)) for h in range(HITS)]


def transient_stimulus(which):
    n = FIRST_HIT + int((HITS * HIT_SPACING + 0.2) * FS)
    x = np.zeros(n, dtype=np.float32)
    rng = Rng((0xA0761D6478BD642F + which) & ((1 << 64) - 1))
    for onset in hit_onsets():
        phase = last = last2 = 0.0
        for i in range(min(int(0.4 * FS), n - onset)):
            t = i / FS
            w = rng.next()
            if which == 0:
                phase += 2 * np.pi * (45.0 + 115.0 * np.exp(-t / 0.03)) / FS
                v = 0.9 * np.exp(-t / 0.12) * np.sin(phase)
            elif which == 1:
                phase += 2 * np.pi * 180.0 / FS
                v = 0.5 * np.exp(-t / 0.05) * np.sin(phase) + 0.45 * np.exp(-t / 0.08) * w
            elif which == 2:
                env = 0.0
                for k in range(3):
                    if t >= 0.01 * k:
                        env = max(env, np.exp(-(t - 0.01 * k) / 0.004))
                env = max(env, 0.5 * np.exp(-(t - 0.02) / 0.09) if t >= 0.02 else 0.0)
                v = 0.45 * env * (w - last)
            else:
                v = 0.22 * np.exp(-t / 0.03) * (w - 2.0 * last + last2)
            last2, last = last, w
            x[onset + i] = np.float32(v)
    return np.c_[x, x]


def check_transients(ref, P, report):
    """Sample peaks of drum-like hits: the figures a lookahead decides. The model delays
    its audio latencySamples behind its detector, as the plugin does."""
    if "transients" not in ref:
        report["transients"] = "the reference has no transients section"
        return
    window = int(ONSET_MS * 1e-3 * FS)
    out = {}
    for c in ref["transients"]["cases"]:
        name, depth = c["id"].split("/depth")
        y = simulate(transient_stimulus(HIT_NAMES.index(name)), knobs(depthPct=float(depth)), P)[:, 0]
        onset = np.mean([db(np.abs(y[o:o + window]).max()) for o in hit_onsets()])
        out[c["id"]] = dict(samplePeakErrorDb=round(db(np.abs(y).max()) - c["peakDb"], 3),
                            onsetPeakErrorDb=round(float(onset) - c["onsetPeakDb"], 3))
    report["transients"] = out


# ── Law points ───────────────────────────────────────────────────────────────
def law_points(ref, P):
    points = []
    settings = [dict(depthPct=d, upPct=u, dnPct=n, threshPct=t)
                for d, u, n, t in [(100, 100, 100, 100), (50, 100, 100, 100), (25, 100, 100, 100), (100, 0, 100, 100),
                                   (100, 100, 0, 100), (100, 50, 50, 100), (100, 200, 200, 100), (100, 100, 100, 0),
                                   (100, 100, 100, 200), (75, 150, 100, 150)]]
    for b, band in enumerate(BANDS):
        for s in settings:
            K = knobs(depthPct=float(s["depthPct"]), upPct=float(s["upPct"]), dnPct=float(s["dnPct"]))
            K["threshPct"] = [float(s["threshPct"])] * 3
            for level in range(-120, 13, 6):
                points.append([b, s["depthPct"], s["upPct"], s["dnPct"], s["threshPct"], level,
                               round(float(law(float(level), b, K, P)), 4)])

    # Measured single-band points beside what the law says. The tone sits well inside its
    # band; the low band is left out because its 30 Hz tone ripples the detector.
    st = ref["static"]
    levels = np.array(st["levelsDb"])
    measured = []
    for c in st["curves"]:
        parts = c["id"].split("/")
        if parts[0] not in ("mid", "high") or not parts[1].startswith(("depth", "thresh")) or len(c["gainDb"]) != len(levels):
            continue
        b = BANDS.index(parts[0])
        K = c["knobs"]
        d = K["depthPct"] / 100.0
        pre_db = 20 * np.log10(1 + d * (amp(P["preDb"]) - 1))
        static_db = pre_db + 20 * np.log10(1 + d * (amp(P["makeupDb"][b]) - 1))
        for i in range(0, len(levels), 10):
            level = float(levels[i])
            measured.append([b, K["depthPct"], K["upPct"], K["dnPct"], K["threshPct"][b], c["toneHz"][0], level,
                             round(level + pre_db, 3), c["gainDb"][i],
                             round(float(law(level + pre_db, b, K, P) + static_db), 3)])
    return points, measured


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("reference")
    ap.add_argument("--out", help="write the model and law points here")
    ap.add_argument("--quick", action="store_true", help="skip the slow checks (static curves, programme material)")
    args = ap.parse_args()

    ref = json.load(open(args.reference))
    P = copy.deepcopy(SEED)
    report = {}
    fit_crossover(ref, P, report)
    fit_depth_law(ref, P, report)
    fit_static(ref, P, report)
    fit_timing(ref, P, report)
    check_link(ref, P, report)
    check_positions(ref, P, report)
    if not args.quick:
        check_static(ref, P, report)
        check_program(ref, P, report)
        check_transients(ref, P, report)

    P["sampleRate"] = FS
    P["stereoLink"] = "mean of the channels' squared band signals"
    P["cleanXoverOnHz"] = [report["crossover/cleanOn"]["f1Hz"], report["crossover/cleanOn"]["f2Hz"]]
    print(json.dumps(dict(model=P, modelAgainstMeasurements=report), indent=1))

    if args.out:
        points, measured = law_points(ref, P)
        doc = dict(
            about=("Gain-law points and model constants fitted by tools/ott-measure/fit.py from reference-48k.json. "
                   "Numbers only: measurements of an installed plugin's behaviour, nothing copied from it."),
            units=dict(
                detectorLevelDb="10 log10(2 * mean square) of the band signal at the detector: a steady sine reads as its peak in dBFS. The detector sits after In Gain and after the Depth-blended pre gain.",
                dynamicGainDb="the band's gain change in dB, after Depth and the ceiling/floor, excluding pre gain, makeup and the band gain knob",
                band="0 low, 1 mid, 2 high",
            staticGain="pre(d) = 1 + d (10^(preDb/20) - 1) and makeup_b(d) = 1 + d (10^(makeupDb[b]/20) - 1), amplitude blends with d = depthPct / 100",
                percent="depthPct 0..100; upPct, dnPct and threshPct 0..200 with 100 the default"),
            model=P,
            modelAgainstMeasurements=report,
            points=dict(columns=["band", "depthPct", "upPct", "dnPct", "threshPct", "detectorLevelDb", "dynamicGainDb"], rows=points),
            measuredChecks=dict(
                about=("Single-band tones as measured (the other two band gains at minimum), beside the law. "
                       "measuredGainDb and lawGainDb are output over input, so they include the pre gain and the makeup at that Depth."),
                columns=["band", "depthPct", "upPct", "dnPct", "threshPct", "toneHz", "inputLevelDb", "detectorLevelDb", "measuredGainDb", "lawGainDb"],
                rows=measured))
        with open(args.out, "w") as f:
            json.dump(doc, f, separators=(",", ":"))
            f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
