import type { PluginMeterReading } from "../../types";
import { Dial } from "./Dial";
import { MeterBar, usePluginMeter } from "./meters";
import { fmtDb, fmtMs, normOf, param, type Range } from "./params";
import {
  GATE_AXIS, GATE_DEFAULTS, GATE_HYSTERESIS_DB, GATE_PARAM, GATE_RANGES, gateAxisPos, gateCloseDb, gateDoesNothing,
  gateHint, gateMeterOf, gateSettings, gateSummary, gateView, gateWaitMs, timeDialPos, timeNormFromDial, type GateSettings,
} from "./gate";
import type { PanelDef, PanelProps } from "./types";

const AXIS_SPAN = GATE_AXIS.max - GATE_AXIS.min;
const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

/** The live strip: the open light, the input level against the threshold (solid tick) and
 *  the close level 3 dB under it (faint tick), the gain the gate is applying under it, and
 *  that gain as a number. From the 30 Hz meter rail; subscribes to this plugin's frame only.
 *  With no frame the light is replaced by one muted "no signal" and the bars are empty. */
function GateLive({ trackId, index, itemId, s }: { trackId: string; index: number; itemId?: string; s: GateSettings }) {
  const view = gateView(gateMeterOf(usePluginMeter<PluginMeterReading>(trackId, index), itemId));
  const hint = gateHint(s);
  const desc = view ? `${view.open ? "Open" : "Closed"}: level ${view.levelText}, gain ${view.gainText}. ${hint}` : `No signal. ${hint}`;
  return (
    <div className={`pp-gate-live${view ? "" : " idle"}`} data-testid="v3-gate-live" data-live={view ? "" : undefined}
      data-open={view?.open ? "" : undefined}>
      <div className="pp-gate-stat" data-testid="v3-gate-status">
        {view ? (
          <span className={`pp-gate-led${view.open ? " on" : ""}`} data-testid="v3-gate-open" data-on={view.open ? "" : undefined}
            role="status" aria-label={view.open ? "Gate open" : "Gate closed"} />
        ) : <span className="v none" title="No meter frames: play to see the gate work">no signal</span>}
        <span className="nm">{view ? (view.open ? "Open" : "Closed") : "Gate"}</span>
      </div>
      <div className="pp-gate-bars" role="img" aria-label={desc} title={desc}>
        <div className="pp-gate-level">
          {view && <i className="fill" data-testid="v3-gate-level" style={{ width: pct(view.level) }} />}
          <i className="cls" data-testid="v3-gate-close-tick" style={{ left: pct(gateAxisPos(gateCloseDb(s.thresholdDb))) }} />
          <i className="thr" data-testid="v3-gate-thr-tick" style={{ left: pct(gateAxisPos(s.thresholdDb)) }} />
        </div>
        <MeterBar value={view ? view.reductionDb : undefined} max={AXIS_SPAN} tone="gr" label="Gate gain"
          valueText={view ? `${view.gainText} of gain` : "No signal"} testId="v3-gate-gr" />
      </div>
      <div className="pp-gate-read">
        <span className={`v${view && view.reductionDb >= 0.05 ? " dn" : ""}${view ? "" : " none"}`} data-testid="v3-gate-gain">
          {view ? view.gainText : "–"}
        </span>
        <span className="nm">Gain</span>
      </div>
    </div>
  );
}

function GatePanel({ plugin, trackId, setParam }: PanelProps) {
  const s = gateSettings(plugin);
  const p = (i: number) => param(plugin, i);
  const norm = (i: number, fallback: number, r: Range) => p(i)?.value ?? normOf(undefined, fallback, r);
  const send = (i: number) => (v: number, gesture: string) => setParam(i, v, { gesture });
  // A time dial: the position is the cube root of the normalised value (gate.ts).
  const time = (label: string, i: number, ms: number, fallback: number, r: Range, testId: string, title: string) => (
    <Dial label={label} testId={testId} title={title} norm={timeDialPos(norm(i, fallback, r))}
      defaultNorm={timeDialPos(normOf(p(i), fallback, r))} display={fmtMs(ms)}
      onChange={(pos, gesture) => setParam(i, timeNormFromDial(pos), { gesture })} />
  );
  const nothing = gateDoesNothing(s.rangeDb);
  return (
    <div className={`pp-gate${plugin.enabled ? "" : " off"}`} data-testid="v3-gate">
      <GateLive trackId={trackId} index={plugin.index} itemId={plugin.itemId} s={s} />
      <div className="pp-gate-dials">
        <Dial label="Threshold" testId="v3-gate-threshold" norm={norm(GATE_PARAM.threshold, GATE_DEFAULTS.threshold, GATE_RANGES.threshold)}
          defaultNorm={normOf(p(GATE_PARAM.threshold), GATE_DEFAULTS.threshold, GATE_RANGES.threshold)}
          display={fmtDb(s.thresholdDb)} valueText={`${s.thresholdDb.toFixed(1)} dBFS`}
          title={`Opens at this level; closes ${GATE_HYSTERESIS_DB} dB under it`}
          onChange={send(GATE_PARAM.threshold)} />
        {time("Attack", GATE_PARAM.attack, s.attackMs, GATE_DEFAULTS.attack, GATE_RANGES.attack, "v3-gate-attack",
          "How long the gate takes to open all the way")}
        {time("Hold", GATE_PARAM.hold, s.holdMs, GATE_DEFAULTS.hold, GATE_RANGES.hold, "v3-gate-hold",
          `Stays open this long after the level falls (${fmtMs(gateWaitMs(s.holdMs))} with the fixed 20 ms)`)}
        {time("Release", GATE_PARAM.release, s.releaseMs, GATE_DEFAULTS.release, GATE_RANGES.release, "v3-gate-release",
          "How long the gate takes to close all the way")}
        {/* Range is a gain: 0 dB (no cut) is at the top of the dial, and the arc grows from
            there as the closed gate turns down further. */}
        <Dial label="Range" testId="v3-gate-range" norm={norm(GATE_PARAM.range, GATE_DEFAULTS.range, GATE_RANGES.range)}
          origin={normOf(p(GATE_PARAM.range), 0, GATE_RANGES.range)}
          defaultNorm={normOf(p(GATE_PARAM.range), GATE_DEFAULTS.range, GATE_RANGES.range)}
          display={fmtDb(s.rangeDb)} title="How far a closed gate turns the signal down"
          onChange={send(GATE_PARAM.range)} />
      </div>
      {nothing && (
        <div className="pp-gate-note" data-testid="v3-gate-note" title="At Range 0 dB a closed gate turns nothing down">
          Range 0 dB: the gate changes nothing.
        </div>
      )}
    </div>
  );
}

/** Minimized: a tiny live bar of how far the gate is turning down (idle when no frame). */
function GateMini({ plugin, trackId }: PanelProps) {
  const view = gateView(gateMeterOf(usePluginMeter<PluginMeterReading>(trackId, plugin.index), plugin.itemId));
  return (
    <span className="pp-gate mini" data-testid="v3-gate-mini" data-live={view ? "" : undefined}>
      <MeterBar value={view ? view.reductionDb : undefined} max={AXIS_SPAN} tone="gr" label="Gate gain"
        valueText={view ? `${view.open ? "Open" : "Closed"}, ${view.gainText} of gain` : "No signal"} />
    </span>
  );
}

export const gatePanelDef: PanelDef = {
  title: "Gate",
  Panel: GatePanel,
  summary: gateSummary,
  Mini: GateMini,
  needsTrack: true,   // the live meter
};
