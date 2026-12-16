import { useEffect, useRef } from "react";
import { Range } from "../Range";
import {
  centredAmount, centredDrag, centredLimit, centredValue, choiceIndex, choiceValue, inspectorParams, isChoice,
} from "../pluginParams";
import type { PluginParam } from "../../types";
import type { PanelProps } from "./types";
import { SETTLE_MS, useDragSend } from "./useDragSend";

/** One parameter as a plain row: a menu for a parameter with named choices, otherwise a
 *  slider with the engine's read-out. A slider drag is one undo step. */
function ParamRow({ p, setParam }: { p: PluginParam; setParam: PanelProps["setParam"] }) {
  const drag = useDragSend<number>((v, gesture) => setParam(p.index, v, { gesture }));
  const pointer = useRef(false);
  if (isChoice(p)) {
    return (
      <label className="fader" data-testid="v3-plugin-param" data-param-index={p.index}>
        <span className="nm">{p.name}</span>
        <select aria-label={p.name} value={choiceIndex(p.value, p.choices.length)}
          onChange={(e) => setParam(p.index, choiceValue(Number(e.target.value), p.choices.length))}>
          {p.choices.map((c, i) => <option key={c} value={i}>{c}</option>)}
        </select>
      </label>
    );
  }
  return (
    <label className="fader" data-testid="v3-plugin-param" data-param-index={p.index}>
      <span className="nm">{p.name}</span>
      <Range min={0} max={1} step={0.001} value={drag.live ?? p.value} aria-label={p.name}
        onPointerDown={() => { pointer.current = true; drag.begin(); }}
        onPointerUp={() => { if (pointer.current) { pointer.current = false; drag.end(); } }}
        onPointerCancel={() => { if (pointer.current) { pointer.current = false; drag.end(); } }}
        onChange={(e) => { const v = Number(e.target.value); if (pointer.current) drag.update(v); else drag.nudge(v); }} />
      <span className="v">{p.display ?? p.value.toFixed(2)}</span>
    </label>
  );
}

/** A click on a centred slider is not sent for this long: it may be the first half of the
 *  double click that means 0, and the voice must not jump to the clicked place on the way. */
const CLICK_WAIT_MS = 250;

/** A control that runs both ways from a middle that is "off" (AutoTune's Detune): a slider in
 *  whole units of its own (an arrow key is one), filled from the centre. A drag catches on 0,
 *  a double click anywhere on it goes back to it. A drag is one undo step, and so is the
 *  reset: the double click's own presses are not sent, or (a slow one) share its step. */
function CentredRow({ p, limit, setParam }: { p: PluginParam; limit: number; setParam: PanelProps["setParam"] }) {
  // The press in progress or the last one, the one before it, and the last gesture sent.
  const press = useRef<{ down: boolean; changes: number; id?: string; before?: string; sent?: string }>({ down: false, changes: 0 });
  const waiting = useRef<{ send: () => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const settle = (send: boolean) => {
    const w = waiting.current;
    if (!w) return;
    clearTimeout(w.timer);
    waiting.current = null;
    if (send) w.send();
  };
  useEffect(() => () => settle(true), []);
  const drag = useDragSend<number>((amount, gesture) => {
    settle(false);                                  // this one replaces it
    const send = () => { press.current.sent = gesture; setParam(p.index, centredValue(amount, limit), { gesture }); };
    // The first value of a press is where it landed; from the second on it is a drag.
    if (press.current.down && press.current.changes === 1) waiting.current = { send, timer: setTimeout(() => settle(true), CLICK_WAIT_MS) };
    else send();
  });
  const amount = drag.live ?? centredAmount(p.value, limit);
  const release = () => {
    if (!press.current.down) return;
    drag.end(SETTLE_MS + CLICK_WAIT_MS);
    press.current.down = false;
  };
  const reset = () => {
    const { id, before, sent } = press.current;
    const clickSent = sent !== undefined && (sent === id || sent === before);
    settle(false);
    if (!clickSent && centredAmount(p.value, limit) === 0) { drag.cancel(); return; }   // at 0 already: no empty undo step
    drag.begin(sent === id ? id : before);
    drag.update(0);
    drag.end();
  };
  return (
    <label className="fader" data-testid="v3-plugin-param" data-param-index={p.index}>
      <span className="nm">{p.name}</span>
      <Range centred min={-limit} max={limit} step={1} value={amount} aria-label={p.name} aria-valuetext={p.display}
        title="Double-click for 0"
        onPointerDown={() => { press.current = { ...press.current, down: true, changes: 0, before: press.current.id, id: drag.begin() }; }}
        onPointerUp={release}
        onPointerCancel={release}
        onDoubleClick={reset}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (press.current.down) { press.current.changes += 1; drag.update(centredDrag(v)); } else drag.nudge(v);
        }} />
      <span className="v">{p.display ?? String(amount)}</span>
    </label>
  );
}

/** The plain list of a plugin's controls (what every native row showed before panels):
 *  the fallback for a type with no panel of its own. */
export function GenericParams({ plugin, setParam, all }: Pick<PanelProps, "plugin" | "setParam"> & {
  /** Every parameter, not the short list: for a row whose own panel is standing down (a
   *  plugin on the master), where these rows are the only way to its controls. */
  all?: boolean;
}) {
  return (
    <>
      {(all ? plugin.params : inspectorParams(plugin)).map((p) => {
        const limit = centredLimit(plugin.type, p.index);
        return limit === null ? <ParamRow key={p.index} p={p} setParam={setParam} />
          : <CentredRow key={p.index} p={p} limit={limit} setParam={setParam} />;
      })}
    </>
  );
}

/** The minimized line for a plugin with no panel: its first two controls' read-outs. */
export function genericSummary(plugin: PanelProps["plugin"]): string {
  if (plugin.external) return plugin.type || "VST3";
  const shown = plugin.params.slice(0, 2).map((p) => `${p.name} ${p.display ?? p.value.toFixed(2)}`);
  return shown.length ? shown.join(" · ") : plugin.name;
}
