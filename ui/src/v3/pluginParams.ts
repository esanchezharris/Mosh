import type { Plugin, PluginParam } from "../types";

// How a built-in plugin's controls appear in the inspector.
//
// The engine describes each parameter: a stepped one names its choices (`choices`), and
// every one reads back in its own units (`display`). So a choice is a MENU and a
// continuous value is a slider with a real read-out; nothing here knows what a "key" is.
// What IS decided here is which controls a row shows and in what order.

/** Plugins whose row shows every control, in this order (parameter indices). The engine
 *  only ever appends parameters, so the order a person expects is kept here. */
const FULL_LAYOUTS: Record<string, number[]> = {
  // Key, Scale, Detune, Retune speed, Glide, Amount, Range, Mix, Output, Look-ahead.
  // Detune sits with Key and Scale: all three say WHERE the voice is tuned to (and a preset
  // leaves all three alone); the rest say how it gets there.
  moshAutoTune: [0, 1, 9, 2, 7, 3, 4, 5, 6, 8],
};

/** Controls that run both ways from a middle that means "off", by plugin type and parameter
 *  index: the physical distance to each end, in whole steps of one unit (AutoTune's Detune:
 *  100 cents each way). The row's slider fills from the middle, an arrow key is one unit, a
 *  drag catches on the middle, and a double click goes back to it. */
const CENTRED: Record<string, Record<number, number>> = {
  moshAutoTune: { 9: 100 },
};

/** How far a centred control runs each way, in its own units, or null for any other one. */
export function centredLimit(type: string, paramIndex: number): number | null {
  return CENTRED[type]?.[paramIndex] ?? null;
}

/** A centred control's whole-unit amount (0 in the middle) for its 0-1 value, and back. */
export const centredAmount = (value: number, limit: number): number => {
  const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
  return Math.round((v * 2 - 1) * limit) || 0;   // never -0
};
export const centredValue = (amount: number, limit: number): number =>
  (Math.min(limit, Math.max(-limit, Math.round(amount))) + limit) / (2 * limit);

/** What a DRAGGED centred slider lands on: within two units of the middle is the middle.
 *  The row is narrow enough that a pixel is more than one unit, so without this 0 could not
 *  be hit on purpose. The arrow keys still reach every unit. */
export const centredDrag = (amount: number): number => (Math.abs(amount) <= 2 ? 0 : amount);

/** True when the row shows every control with unit read-outs (it needs a wider value column). */
export function showsEveryParam(plugin: Plugin): boolean {
  return plugin.type in FULL_LAYOUTS || !!plugin.preset;
}

/** The parameters a native plugin's inspector row shows, in display order. */
export function inspectorParams(plugin: Plugin): PluginParam[] {
  const layout = FULL_LAYOUTS[plugin.type];
  if (layout) {
    const byIndex = new Map(plugin.params.map((p) => [p.index, p]));
    const ordered = layout.map((i) => byIndex.get(i)).filter((p): p is PluginParam => p !== undefined);
    // A parameter the layout does not know yet (added to the engine later) still shows, last.
    return [...ordered, ...plugin.params.filter((p) => !layout.includes(p.index))];
  }
  // A preset's stages show EVERY parameter: the chain is only inspectable if the controls
  // it set are on screen (the compressor's output trim is its fifth).
  return plugin.preset ? plugin.params : plugin.params.slice(0, 4);
}

/** A parameter the engine offers as named choices. */
export function isChoice(p: PluginParam): p is PluginParam & { choices: string[] } {
  return Array.isArray(p.choices) && p.choices.length >= 2;
}

/** Which choice a stepped parameter is on: the nearest one to its 0-1 value. */
export function choiceIndex(value: number, count: number): number {
  if (count < 2) return 0;
  const i = Math.round(Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)) * (count - 1));
  return Math.min(count - 1, Math.max(0, i));
}

/** The 0-1 value that selects choice `index` of `count` (what set_plugin_param takes). */
export function choiceValue(index: number, count: number): number {
  if (count < 2) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(index))) / (count - 1);
}

/** A note shown under a plugin's controls when a setting makes another one do nothing.
 *  AutoTune on the chromatic scale allows every note, so its Key changes nothing; a
 *  person moving Key and hearing no difference should be told why. */
export function pluginHint(plugin: Plugin): string | null {
  if (plugin.type !== "moshAutoTune") return null;
  const scale = plugin.params.find((p) => p.index === 1);
  if (!scale || !isChoice(scale)) return null;
  const chosen = scale.choices[choiceIndex(scale.value, scale.choices.length)];
  return chosen === "Chromatic"
    ? "Chromatic allows every note, so Key has no effect. Choose Major or Minor to keep the voice in a key."
    : null;
}
