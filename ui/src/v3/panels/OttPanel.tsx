import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { PluginMeterReading } from "../../types";
import { Dial } from "./Dial";
import { usePluginMeter } from "./meters";
import { clamp, fmtDb, fmtMs, normOf, param, physOf, type Range } from "./params";
import {
  OTT_BANDS, OTT_DEFAULTS, OTT_GAIN_SCALE_DB, OTT_LEVEL_AXIS, OTT_PARAM, OTT_RANGES,
  fmtDepth, ottBandView, ottDynamicsOff, ottMeterOf, ottSettings, ottSummary, ottThresholdsDb, ottTimePct, type OttBandDef,
} from "./ott";
import type { PanelDef, PanelProps } from "./types";
import { useDragSend } from "./useDragSend";

/** How long the clip light stays on after an output sample went past 0 dBFS (the output is
 *  not clamped: the light reports the over, it does not mean it was limited). */
export const OTT_CLIP_HOLD_MS = 1000;

/** True while `on`, and for `ms` after it last fell (a light that does not blink at 30 Hz).
 *  The hold starts on the falling edge, so a short burst still holds for `ms` and then
 *  clears, and a long one holds `ms` past its last true frame. */
function useLatch(on: boolean, ms: number): boolean {
  const [lit, setLit] = useState(on);
  useEffect(() => {
    if (on) { setLit(true); return; }
    const t = setTimeout(() => setLit(false), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on || lit;
}

// ── a band's live bars ─────────────────────────────────────────────────────────────────
const BAR_H = 26;
const yOfDb = (db: number) => (1 - clamp((db - OTT_LEVEL_AXIS.min) / (OTT_LEVEL_AXIS.max - OTT_LEVEL_AXIS.min), 0, 1)) * BAR_H;

/** One band's detector level and its applied gain change, both from the 30 Hz meter rail,
 *  with the gain read-out over the band's name (the level is in the tooltip). The level bar
 *  carries the band's two thresholds as ticks (it lifts below the lower one and cuts above
 *  the upper one; the Threshold slider under the bars moves both). Subscribes to this
 *  plugin's frame only. With no frame the read-out is a muted "–"; the panel says "no
 *  signal" once. */
function OttBandLive({ trackId, index, itemId, band, def, thresholdDb }: {
  trackId: string; index: number; itemId?: string; band: number; def: OttBandDef; thresholdDb: number;
}) {
  const view = ottBandView(ottMeterOf(usePluginMeter<PluginMeterReading>(trackId, index), itemId), band);
  const half = BAR_H / 2;
  const thr = ottThresholdsDb(band, thresholdDb);
  const marks = `lifts below ${Math.round(thr.up)} dBFS, cuts above ${Math.round(thr.down)} dBFS`;
  const desc = view ? `${def.title}: level ${view.levelText}, gain ${view.gainText}; ${marks}` : `${def.title}: no signal; ${marks}`;
  return (
    <div className={`pp-ott-live${view ? "" : " idle"}`} data-testid="v3-ott-band-live" data-live={view ? "" : undefined}
      role="img" aria-label={desc} title={desc}>
      <svg viewBox={`0 0 18 ${BAR_H}`} width={18} height={BAR_H} aria-hidden="true">
        <rect className="pp-ott-trk" x={0} y={0} width={5} height={BAR_H} rx={1} />
        {view && <rect className="pp-ott-level" data-testid="v3-ott-level" x={0} y={(1 - view.level) * BAR_H} width={5} height={view.level * BAR_H} />}
        <line className="pp-ott-thr dn" data-testid="v3-ott-thr-down" data-db={thr.down.toFixed(1)}
          x1={-1.5} x2={6.5} y1={yOfDb(thr.down)} y2={yOfDb(thr.down)} />
        <line className="pp-ott-thr up" data-testid="v3-ott-thr-up" data-db={thr.up.toFixed(1)}
          x1={-1.5} x2={6.5} y1={yOfDb(thr.up)} y2={yOfDb(thr.up)} />
        <rect className="pp-ott-trk" x={10} y={0} width={6} height={BAR_H} rx={1} />
        {view && view.lift > 0 && <rect className="pp-ott-lift" data-testid="v3-ott-lift" x={10} y={half - view.lift * half} width={6} height={view.lift * half} />}
        {view && view.cut > 0 && <rect className="pp-ott-cut" data-testid="v3-ott-cut" x={10} y={half} width={6} height={view.cut * half} />}
        <line className="pp-ott-mid" x1={9} x2={17} y1={half} y2={half} />
      </svg>
      <span className="pp-ott-read">
        <span className={`g${!view ? " none" : view.gainDb > 0.05 ? " up" : view.gainDb < -0.05 ? " dn" : ""}`} data-testid="v3-ott-gain"
          title={view?.over ? `Beyond the bar's ±${OTT_GAIN_SCALE_DB} dB` : undefined}>
          {view ? view.gainText : "–"}{view?.over ? "!" : ""}
        </span>
        <span className="nm">{def.label}</span>
      </span>
    </div>
  );
}

/** The panel's status column beside Output, in the dials' footer (value over its fixed
 *  "Clip" caption, like every control): lit while the output is over 0 dBFS (Mosh OTT does
 *  not clamp its output; overs pass to whatever follows it) while frames arrive, and one
 *  muted "no signal" in the value slot when none do. */
function OttStatus({ trackId, index, itemId }: { trackId: string; index: number; itemId?: string }) {
  const meter = ottMeterOf(usePluginMeter<PluginMeterReading>(trackId, index), itemId);
  const lit = useLatch(!!meter?.clipped, OTT_CLIP_HOLD_MS);
  return (
    <div className={`pp-ott-stat${meter ? "" : " idle"}`} data-testid="v3-ott-status">
      {meter ? (
        <span className={`pp-ott-clip${lit ? " on" : ""}`} data-testid="v3-ott-clip" data-on={lit ? "" : undefined}
          role="status" aria-label={lit ? "Output over 0 dBFS" : "Output under 0 dBFS"}
          title="Lights when the output goes over 0 dBFS. OTT does not clip it: turn Output down, or follow it with a limiter" />
      ) : <span className="v none" title="No meter frames: play to see the clip light">no signal</span>}
      <span className="nm">Clip</span>
    </div>
  );
}

// ── a band's two sliders: its gain (-12..+12 dB) and its threshold (-24..+24 dB) ───────
const roundTenth = (db: number) => Math.round(db * 10) / 10;
const BAND_KEYS: Record<string, (db: number, fine: boolean, r: Range) => number> = {
  ArrowUp: (d, f) => d + (f ? 0.1 : 0.5), ArrowRight: (d, f) => d + (f ? 0.1 : 0.5),
  ArrowDown: (d, f) => d - (f ? 0.1 : 0.5), ArrowLeft: (d, f) => d - (f ? 0.1 : 0.5),
  PageUp: (d) => d + 3, PageDown: (d) => d - 3,
  Home: (_d, _f, r) => r.min, End: (_d, _f, r) => r.max, Delete: () => 0, Backspace: () => 0,
};

/** A band setting in dB as a thin bipolar bar with a caption and its read-out: drag sideways
 *  (Shift = fine), arrow keys ±0.5 dB (Shift ±0.1), PageUp/Down ±3 dB, Home/End the ends,
 *  double-click or Delete for 0 dB. One drag (or one burst of keys) is one undo step. */
function BandSlider({ kind, name, caption, hint, range, p, onSend }: {
  kind: "trim" | "thr"; name: string; caption: string; hint: string; range: Range;
  p: ReturnType<typeof param>; onSend: (norm: number, gesture: string) => void;
}) {
  const drag = useDragSend<number>((db, g) => onSend(normOf(p, db, range), g));
  const start = useRef<{ x: number; db: number; w: number } | null>(null);
  const db = drag.live ?? physOf(p, range);
  const pos = (db - range.min) / (range.max - range.min);     // 0..1, centre 0.5
  const lo = Math.min(pos, 0.5), hi = Math.max(pos, 0.5);
  const text = fmtDb(db);
  const finish = () => { if (start.current) { start.current = null; drag.end(); } };
  return (
    <div className={`pp-ott-trim ${kind}`} role="slider" tabIndex={0} data-testid={`v3-ott-${kind}`} aria-label={name}
      aria-valuemin={range.min} aria-valuemax={range.max} aria-valuenow={roundTenth(db)} aria-valuetext={text}
      title={`${name}: ${hint} (drag, arrows; double-click for 0 dB)`}
      onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        e.currentTarget.focus();
        start.current = { x: e.clientX, db, w: e.currentTarget.getBoundingClientRect().width || 80 };
        drag.begin();
      }}
      onPointerMove={(e) => {
        const s = start.current;
        if (!s) return;
        const span = (range.max - range.min) * (e.shiftKey ? 0.25 : 1);
        drag.update(roundTenth(clamp(s.db + ((e.clientX - s.x) / s.w) * span, range.min, range.max)));
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onDoubleClick={() => drag.nudge(0)}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const k = BAND_KEYS[e.key];
        if (!k) return;
        e.preventDefault();
        drag.nudge(roundTenth(clamp(k(physOf(p, range), e.shiftKey, range), range.min, range.max)));
      }}>
      <span className="cap" aria-hidden="true">{caption}</span>
      <span className="pp-ott-trimbar" aria-hidden="true">
        <i className="fill" style={{ left: `${(lo * 100).toFixed(1)}%`, width: `${((hi - lo) * 100).toFixed(1)}%` }} />
        <i className="ctr" />
      </span>
      <span className={`v${Math.abs(db) >= 0.05 ? " set" : ""}`}>{text.replace(" dB", "")}</span>
    </div>
  );
}

// ── the panel ──────────────────────────────────────────────────────────────────────────
const pct = (fraction: number) => `${Math.round(fraction * 100)}%`;

function OttPanel({ plugin, trackId, setParam }: PanelProps) {
  const s = ottSettings(plugin);
  const send = (i: number) => (norm: number, gesture: string) => setParam(i, norm, { gesture });
  const def = (i: number, phys: number, r: Range) => normOf(param(plugin, i), phys, r);
  const norm = (i: number) => param(plugin, i)?.value ?? 0;
  const off = ottDynamicsOff(s.amount);
  const timePct = `${Math.round(ottTimePct(s.time))}%`;
  // A snapshot from before the measured OTT has seven parameters: the newer controls are
  // left out rather than drawn dead.
  const has = (i: number) => !!param(plugin, i);
  return (
    <div className={`pp-ott${plugin.enabled ? "" : " off"}`} data-testid="v3-ott">
      <div className={`pp-ott-bands${off ? " skipped" : ""}`}>
        {OTT_BANDS.map((b, i) => (
          <div key={b.key} className="pp-ott-band" data-band={b.key}>
            <span className="pp-ott-bh" title={b.title}>{b.range}</span>
            <OttBandLive trackId={trackId} index={plugin.index} itemId={plugin.itemId} band={i} def={b} thresholdDb={s.thresholds[i]} />
            <BandSlider kind="trim" name={param(plugin, b.param)?.name ?? `${b.label} Gain`} caption="gain" range={OTT_RANGES.trim}
              hint="this band's level after its compression" p={param(plugin, b.param)} onSend={send(b.param)} />
            {has(b.thresholdParam) && (
              <BandSlider kind="thr" name={param(plugin, b.thresholdParam)?.name ?? `${b.label} Threshold`} caption="thr"
                range={OTT_RANGES.threshold} hint="moves both of this band's thresholds (the two ticks on its level bar)"
                p={param(plugin, b.thresholdParam)} onSend={send(b.thresholdParam)} />
            )}
          </div>
        ))}
      </div>
      <div className="pp-ott-dials">
        <Dial label="Depth" norm={norm(OTT_PARAM.amount)} display={fmtDepth(s.amount)}
          title="Depth: how much of the compression is applied"
          defaultNorm={def(OTT_PARAM.amount, OTT_DEFAULTS.amount, OTT_RANGES.amount)} onChange={send(OTT_PARAM.amount)}
          testId="v3-ott-amount" />
        <Dial label="Time" norm={norm(OTT_PARAM.time)} display={timePct}
          valueText={`${timePct} (${fmtMs(s.time)})`}
          title={`Time ${timePct}: how slowly each band lets go; lower is faster and more aggressive`}
          defaultNorm={def(OTT_PARAM.time, OTT_DEFAULTS.time, OTT_RANGES.time)} onChange={send(OTT_PARAM.time)}
          testId="v3-ott-time" />
        {has(OTT_PARAM.upward) && (
          <Dial label="Up" norm={norm(OTT_PARAM.upward)} display={pct(s.upward)}
            title="Upward: how hard quiet parts are lifted (up to 200%)"
            defaultNorm={def(OTT_PARAM.upward, OTT_DEFAULTS.upward, OTT_RANGES.upward)} onChange={send(OTT_PARAM.upward)}
            testId="v3-ott-up" />
        )}
        {has(OTT_PARAM.downward) && (
          <Dial label="Down" norm={norm(OTT_PARAM.downward)} display={pct(s.downward)}
            title="Downward: how hard loud parts are pushed down"
            defaultNorm={def(OTT_PARAM.downward, OTT_DEFAULTS.downward, OTT_RANGES.downward)} onChange={send(OTT_PARAM.downward)}
            testId="v3-ott-down" />
        )}
      </div>
      <div className="pp-ott-dials">
        {has(OTT_PARAM.inGain) && (
          <Dial label="In" norm={norm(OTT_PARAM.inGain)} display={fmtDb(s.inGain)}
            title="In: level into the compression (louder in means more squeeze)"
            origin={normOf(param(plugin, OTT_PARAM.inGain), 0, OTT_RANGES.inGain)}
            defaultNorm={def(OTT_PARAM.inGain, OTT_DEFAULTS.inGain, OTT_RANGES.inGain)} onChange={send(OTT_PARAM.inGain)}
            testId="v3-ott-in" />
        )}
        <Dial label="Mix" norm={norm(OTT_PARAM.mix)} display={pct(s.mix)}
          defaultNorm={def(OTT_PARAM.mix, OTT_DEFAULTS.mix, OTT_RANGES.mix)} onChange={send(OTT_PARAM.mix)}
          testId="v3-ott-mix" />
        <Dial label="Output" norm={norm(OTT_PARAM.output)} display={fmtDb(s.output)}
          origin={normOf(param(plugin, OTT_PARAM.output), 0, OTT_RANGES.output)}
          defaultNorm={def(OTT_PARAM.output, OTT_DEFAULTS.output, OTT_RANGES.output)} onChange={send(OTT_PARAM.output)}
          testId="v3-ott-output" />
        <OttStatus trackId={trackId} index={plugin.index} itemId={plugin.itemId} />
      </div>
      {off && (
        <div className="pp-ott-note" data-testid="v3-ott-note" title="At Depth 0 nothing is compressed; In, the band gains, Mix and Output still apply">
          Depth 0: no compression.
        </div>
      )}
    </div>
  );
}

/** Minimized (44×14): each band's live gain change as a bipolar bar on one baseline (lift
 *  up, cut down); just the baseline when no frame arrives. */
const MINI_W = 44, MINI_H = 14, MINI_MID = MINI_H / 2;
function OttMini({ plugin, trackId }: PanelProps) {
  const meter = ottMeterOf(usePluginMeter<PluginMeterReading>(trackId, plugin.index), plugin.itemId);
  return (
    <svg className={`pp-ott-mini${meter ? "" : " idle"}`} data-testid="v3-ott-mini" viewBox={`0 0 ${MINI_W} ${MINI_H}`}
      width={MINI_W} height={MINI_H} role="img"
      aria-label={meter ? `Band gains ${OTT_BANDS.map((b, i) => `${b.label} ${ottBandView(meter, i)?.gainText ?? "–"}`).join(", ")}` : "No signal"}>
      <line className="pp-ott-mid" x1={0} x2={MINI_W} y1={MINI_MID} y2={MINI_MID} />
      {meter && OTT_BANDS.map((b, i) => {
        const v = ottBandView(meter, i);
        const x = 2 + i * 15;
        return (
          <g key={b.key}>
            {v && v.lift > 0 && <rect className="pp-ott-lift" x={x} y={MINI_MID - v.lift * MINI_MID} width={10} height={v.lift * MINI_MID} />}
            {v && v.cut > 0 && <rect className="pp-ott-cut" x={x} y={MINI_MID} width={10} height={v.cut * MINI_MID} />}
          </g>
        );
      })}
    </svg>
  );
}

export const ottPanelDef: PanelDef = { title: "OTT", Panel: OttPanel, summary: ottSummary, Mini: OttMini, needsTrack: true };
