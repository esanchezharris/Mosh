import { describe, it, expect } from "vitest";
import {
  centredAmount, centredDrag, centredLimit, centredValue, choiceIndex, choiceValue, inspectorParams, isChoice, pluginHint, showsEveryParam,
} from "./pluginParams";
import { builtinParamDisplay, builtinParamSnap, builtinPlugin } from "../mock/builtins";
import type { Plugin, PluginParam } from "../types";

const autotune = (): Plugin => builtinPlugin("moshAutoTune", 2)!;
const names = (ps: PluginParam[]) => ps.map((p) => p.name);

describe("choiceIndex / choiceValue", () => {
  it("round-trips every choice of a twelve-note key menu", () => {
    for (let i = 0; i < 12; i++) expect(choiceIndex(choiceValue(i, 12), 12)).toBe(i);
    expect(choiceValue(7, 12)).toBeCloseTo(7 / 11, 10);
    expect(choiceValue(1, 3)).toBe(0.5);
  });

  it("reads an in-between value as the nearest choice", () => {
    expect(choiceIndex(0.8, 12)).toBe(9);    // 8.8 -> A
    expect(choiceIndex(0.49, 3)).toBe(1);
    expect(choiceIndex(0.24, 3)).toBe(0);
  });

  it("stays inside the menu for values and indices that are not", () => {
    expect(choiceIndex(-1, 12)).toBe(0);
    expect(choiceIndex(9, 12)).toBe(11);
    expect(choiceIndex(Number.NaN, 12)).toBe(0);
    expect(choiceValue(99, 12)).toBe(1);
    expect(choiceValue(-3, 12)).toBe(0);
    expect(choiceIndex(0.7, 1)).toBe(0);
    expect(choiceValue(0, 1)).toBe(0);
  });
});

describe("inspectorParams", () => {
  it("shows all ten AutoTune controls: key, scale and detune first, glide beside retune speed", () => {
    expect(names(inspectorParams(autotune()))).toEqual(
      ["Key", "Scale", "Detune", "Retune speed", "Glide", "Amount", "Range", "Mix", "Output", "Look-ahead"]);
    expect(showsEveryParam(autotune())).toBe(true);
  });

  it("still shows a parameter the layout does not know about, last", () => {
    const p = autotune();
    p.params.push({ index: 10, name: "Formant", value: 0.5 });
    expect(names(inspectorParams(p)).at(-1)).toBe("Formant");
    expect(inspectorParams(p)).toHaveLength(11);
  });

  it("keeps other built-ins to their first four controls unless a preset inserted them", () => {
    const comp = builtinPlugin("compressor", 1)!;
    expect(inspectorParams(comp)).toHaveLength(4);
    expect(showsEveryParam(comp)).toBe(false);
    comp.preset = { id: "mosh.clean-lead", name: "Mosh Clean Lead v0", revision: 0, stage: 1 };
    expect(inspectorParams(comp)).toHaveLength(comp.params.length);
    expect(showsEveryParam(comp)).toBe(true);
  });
});

describe("a control that runs both ways from its middle (AutoTune's Detune)", () => {
  it("is Detune, 100 cents each way, and nothing else", () => {
    expect(centredLimit("moshAutoTune", 9)).toBe(100);
    expect(autotune().params[9]).toMatchObject({ index: 9, name: "Detune", value: 0.5, display: "0 cents" });
    for (let i = 0; i < 9; i++) expect(centredLimit("moshAutoTune", i)).toBeNull();
    expect(centredLimit("compressor", 9)).toBeNull();
  });

  it("round-trips every whole cent, with 0 exactly on the middle", () => {
    for (let c = -100; c <= 100; c++) expect(centredAmount(centredValue(c, 100), 100)).toBe(c);
    expect(centredValue(0, 100)).toBe(0.5);
    expect(centredValue(-20, 100)).toBeCloseTo(0.4, 12);
    expect(Object.is(centredAmount(0.4999, 100), 0)).toBe(true);   // not -0
    expect(centredValue(250, 100)).toBe(1);
    expect(centredAmount(Number.NaN, 100)).toBe(0);
  });

  it("a drag catches on 0 within two cents and is left alone beyond that", () => {
    expect([-3, -2, -1, 0, 1, 2, 3].map(centredDrag)).toEqual([-3, 0, 0, 0, 0, 0, 3]);
  });

  it("the mock reads and snaps it as the engine does: a sign on both sides, whole cents", () => {
    expect([0, 0.4, 0.5, 0.6, 1].map((v) => builtinParamDisplay("moshAutoTune", 9, v)))
      .toEqual(["-100 cents", "-20 cents", "0 cents", "+20 cents", "+100 cents"]);
    expect(builtinParamSnap("moshAutoTune", 9, 0.4013)).toBeCloseTo(0.4, 12);
    expect(builtinParamSnap("moshAutoTune", 2, 0.4013)).toBe(0.4013);
  });
});

describe("isChoice", () => {
  it("is true only for a parameter that names at least two choices", () => {
    const [key, , retune] = autotune().params;
    expect(isChoice(key)).toBe(true);
    expect(isChoice(retune)).toBe(false);
    expect(isChoice({ index: 0, name: "X", value: 0, choices: ["only"] })).toBe(false);
  });
});

describe("pluginHint", () => {
  it("explains that Key does nothing on the chromatic scale, and stops once a scale is chosen", () => {
    const p = autotune();
    expect(pluginHint(p)).toMatch(/Key has no effect/);
    p.params[1].value = choiceValue(1, 3);   // Major
    expect(pluginHint(p)).toBeNull();
    p.params[1].value = choiceValue(2, 3);   // Minor
    expect(pluginHint(p)).toBeNull();
  });

  it("says nothing for other plugins", () => {
    expect(pluginHint(builtinPlugin("compressor", 1)!)).toBeNull();
  });
});
