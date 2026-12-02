import { afterEach, describe, expect, it } from "vitest";
import {
  beginKeyRebindRecording, endKeyRebindRecording, isTextEntryElement, keyRebindRecording, textEntryFocused,
} from "./textEntry";

const input = (type?: string): HTMLInputElement => {
  const el = document.createElement("input");
  if (type !== undefined) el.type = type;
  return el;
};

describe("isTextEntryElement", () => {
  it.each(["text", "search", "email", "url", "number", "tel", "password"])("input type=%s is text entry", (type) => {
    expect(isTextEntryElement(input(type))).toBe(true);
  });

  it("an input with no type is text entry", () => {
    expect(isTextEntryElement(input())).toBe(true);
  });

  it.each(["range", "checkbox", "radio", "button", "submit", "color", "file"])("input type=%s is not", (type) => {
    expect(isTextEntryElement(input(type))).toBe(false);
  });

  it("a textarea is text entry", () => {
    expect(isTextEntryElement(document.createElement("textarea"))).toBe(true);
  });

  it.each(["", "true", "plaintext-only"])('contenteditable="%s" is text entry', (value) => {
    const el = document.createElement("div");
    el.setAttribute("contenteditable", value);
    expect(isTextEntryElement(el)).toBe(true);
  });

  it('contenteditable="false" and a plain div are not', () => {
    const off = document.createElement("div");
    off.setAttribute("contenteditable", "false");
    expect(isTextEntryElement(off)).toBe(false);
    expect(isTextEntryElement(document.createElement("div"))).toBe(false);
  });

  it("select, button, role=slider, window, document and null are not", () => {
    const slider = document.createElement("div");
    slider.setAttribute("role", "slider");
    expect(isTextEntryElement(document.createElement("select"))).toBe(false);
    expect(isTextEntryElement(document.createElement("button"))).toBe(false);
    expect(isTextEntryElement(slider)).toBe(false);
    expect(isTextEntryElement(window)).toBe(false);
    expect(isTextEntryElement(document)).toBe(false);
    expect(isTextEntryElement(null)).toBe(false);
    expect(isTextEntryElement(undefined)).toBe(false);
  });
});

describe("textEntryFocused", () => {
  it("follows document.activeElement", () => {
    const field = input("text");
    const box = input("checkbox");
    document.body.append(field, box);
    field.focus();
    expect(textEntryFocused()).toBe(true);
    box.focus();
    expect(textEntryFocused()).toBe(false);
    field.remove();
    box.remove();
  });
});

describe("key-rebind recorder flag", () => {
  afterEach(() => { while (keyRebindRecording()) endKeyRebindRecording(); });

  it("is off by default, on while any recorder waits, and never goes negative", () => {
    expect(keyRebindRecording()).toBe(false);
    beginKeyRebindRecording();
    beginKeyRebindRecording();
    endKeyRebindRecording();
    expect(keyRebindRecording()).toBe(true);
    endKeyRebindRecording();
    expect(keyRebindRecording()).toBe(false);
    endKeyRebindRecording();
    beginKeyRebindRecording();
    expect(keyRebindRecording()).toBe(true);
  });
});
