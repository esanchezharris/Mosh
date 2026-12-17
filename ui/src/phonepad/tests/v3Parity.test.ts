import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The pad is a separate single-file bundle, so it carries copies of the V3 colours rather than
// importing ui/src/v3/tokens.css (which is scoped to `.v3-shell` and sits outside the pad's
// staging-freshness inputs). This test is what keeps the copies honest.
function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}
function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new TypeError(`No ${selector} block`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  if (close < 0) throw new TypeError(`Unclosed ${selector} block`);
  return css.slice(open + 1, close);
}
function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of body.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined && !found.has(name)) found.set(name, value.trim().replace(/\s+/g, " ").toLowerCase());
  }
  return found;
}

const padCss = read("../src/styles.css");
const pad = declarations(block(padCss, ":root"));
// Only the first `.v3-shell { … }` block: the colorway rules after it redefine --accent.
const v3 = declarations(block(read("../../v3/tokens.css"), ".v3-shell"));

// pad token -> the V3 token it copies
const mirrored = [
  ["--bg", "--bg"], ["--surface", "--surface"], ["--surface2", "--surface2"], ["--sunken", "--rail"],
  ["--text", "--text"], ["--muted", "--muted"], ["--fog-label", "--fog-label"], ["--fog-line", "--fog-line"],
  ["--line", "--line"], ["--accent", "--accent"], ["--accent-ink", "--v2-accent-ink"],
  ["--record", "--record"], ["--record-ink", "--v2-rec"], ["--warn", "--warn"],
  ["--mono", "--mono"], ["--ease-out", "--ease-out"],
] as const;

describe("phone pad mirrors the V3 look", () => {
  it.each(mirrored)("pad %s equals V3 %s", (padName, v3Name) => {
    const expected = v3.get(v3Name);
    expect(expected, `V3 ${v3Name} is defined`).toMatch(/\S/);
    expect(pad.get(padName)).toBe(expected);
  });

  it("carries nothing of the old paper look and nothing iOS Safari may not support", () => {
    const css = padCss.toLowerCase();
    expect(css).not.toContain("#efe6d5");
    expect(css).not.toContain("gradient(");
    expect(css).not.toContain("color-mix(");
    expect(css).not.toMatch(/color-scheme:\s*light/);
    expect(css).not.toContain("@import");
  });

  it("paints the browser chrome with the pad background and keeps the staging marker", () => {
    const html = read("../index.html");
    const theme = /<meta name="theme-color" content="([^"]+)">/.exec(html)?.[1];
    expect(theme?.toLowerCase()).toBe(pad.get("--bg"));
    expect(html).toContain("MOSHI · LOCAL");
  });
});
