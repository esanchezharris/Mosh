# Moshi phone pad design contract (V3)

The pad served at `/pad` wears the V3 look: the compact dark studio of the desktop
shell, on a phone. It replaced the warm-paper DAWN companion look on 2026-12-03. Only
the stylesheet and the `theme-color` changed; every id, label, `data-id`, command and
policy is what it was (`view.ts` binds by id and sets `body[data-state]`, nothing else).

## 1. Identity

Flat dark surfaces, 1px lines, lime for the primary action, red for recording. No
paper, no gradients, no shadows. The state is always written in the banner; colour
only repeats it.

## 2. Colour

The values are copies of `ui/src/v3/tokens.css` (the first `.v3-shell { … }` block),
written as literals in `src/styles.css`. The pad is a separate single-file bundle:
`tokens.css` is scoped to `.v3-shell`, and a file outside `ui/src/phonepad/` is not an
input to the staging freshness check (`cmake/BuildCompanion.cmake`), so it is not
imported. `tests/v3Parity.test.ts` fails when a copy drifts: **change `tokens.css` and
the pad together.**

| Pad token | Value | V3 source | Used for |
|---|---|---|---|
| `--bg` | `#0B0C0C` | `--bg` | Page, `html`, `theme-color` |
| `--surface` | `#161A1A` | `--surface` | Banner; disabled tiles and controls |
| `--surface2` | `#1E2424` | `--surface2` | Enabled tiles, fields, small buttons |
| `--sunken` | `#0E1010` | `--rail` | The pad well behind the tiles |
| `--text` | `#F2EEE6` | `--text` | Labels, state, `#status` |
| `--muted` | `#8E928E` | `--muted` | `#entry`, `#sub`, `#connection`, disabled ink |
| `--fog-label` | `#6E7270` | `--fog-label` | The 10px tile marker |
| `--fog-line` | `#2A2E2E` | `--fog-line` | Quiet borders |
| `--line` | `#3A4040` | `--line` | Field and Stop borders |
| `--accent` | `#C6F542` | `--accent` | Keep fill, focus outline, PLAY state |
| `--accent-ink` | `#0B0C0C` | `--v2-accent-ink` | Ink on the Keep fill |
| `--record` | `#E0342C` | `--record` | REC banner and state, the Record tile while recording |
| `--record-ink` | `#FF8B7A` | `--v2-rec` | Small red text (the idle Record marker) |
| `--warn` | `#E8C15A` | `--warn` | Again border and label |
| `--mono` | V3 stack | `--mono` | State, tiles, fields |
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` | `--ease-out` | Press |

`--rec-idle` `#3A2020` and `--rec-idle-line` `#5A2A26` are the desktop transport's idle
record button (`ui/src/v3/shell.css`, `.tp .rec`); they are literals there too, so the
parity test does not cover them.

**Dark only, lime only.** V3 has no light theme, so the pad ignores
`prefers-color-scheme`. The desktop's four colorways are not mirrored: the phone cannot
learn the desktop's choice without a new field in `/api/state`. This is an explicit
exemption from "honor all four colorways" in `ui/src/v3/DESIGN.md`.

No `color-mix()` (it needs iOS 16.2 and the bundle does not downlevel CSS).

## 3. Type

| Level | Size | Weight | Use |
|---|---:|---:|---|
| State | 21px | 900 | Banner |
| Tile label | 20px (17px on short screens) | 900 | Keep, Again, Play All |
| Record label | 19px on every screen | 900 | Put Me In |
| Stop label | 17px | 900 | Stop |
| Field | 16px | 400 | Select and number inputs (Safari zooms the page when a focused field is under 16px) |
| Small button | 13px | 600 | Start, Go, Set, Review |
| Small | 12px | 400 | Sub-labels, context, status |
| Marker | 10px | 400 | Tile marker |

No tile label is under 17px. Mono is the V3 stack verbatim. The body font is
`-apple-system, "SF Pro Text", system-ui, Arial, sans-serif`, which differs from V3's
(`"SF Pro Text", Inter, system-ui, …`) on purpose: on an iPhone the system font is the
right face, and the pad loads no web font.

## 4. Layout

One column capped at 430px, centred on larger screens. The pad grid fills the rest of
the dynamic viewport with a 340px minimum. All four safe-area insets are padded
(`viewport-fit=cover`). Below 720px of height (roughly what Safari leaves with its
toolbars showing) the page scrolls instead of squeezing and tile labels step down to
their floors. Tiles are at least 64px tall; every other control is at least 48px.
Radius is 8px for the banner, pad and tiles, 6px for fields and small buttons.

## 5. Buttons

| Tile | Enabled | Desktop analogue |
|---|---|---|
| Keep | `--accent` fill, `--accent-ink` label | `.btn.pri` |
| Again | `--surface2`, `--warn` border and label | `.btn` with the warning colour |
| Play All | `--surface2`, `--fog-line` border, `--text` label | `.btn` |
| Put Me In (Record) | `--rec-idle` fill, `--rec-idle-line` border, `--text` label | transport record, idle |
| Stop | `--surface2`, `--line` border, `--text` label | `.btn` |

- **Disabled** (any tile): `--surface` fill on the `--sunken` well, `--fog-line` border,
  `--muted` label. Never opacity alone. With every tile disabled (PAIR PHONE, SETUP
  NEEDED, DISCONNECTED) the five tiles are still visible as tiles.
- **Record while recording**: the pad's policy disables Record during a take, and the
  disabled tile is then filled `--record` with a white label
  (`body[data-state="REC"] .tile.rec:disabled`). It is a status light, like the desktop
  transport's record button when it is on; it is not pressable.
- **Press**: `scale(.97)` over 160ms `--ease-out`; nothing under reduced motion.
- **Focus**: `outline: 2px solid var(--accent); outline-offset: 2px`, the same rule as
  the desktop.
- The desktop Quick record strip and the Booth show the same actions with `.btn`,
  `.btn.pri` and `.btn.recb`; their colours are theirs and are not changed from here.

`#status` is `--text`, not muted: refusals and pairing instructions appear only there.

## 6. Accepted debt

| Item | Why accepted | Exit |
|---|---|---|
| White on `--record` is about 4.47:1 (hand-calculated), just under 4.5 | The Record label is 19px at weight 900, which counts as large text (3:1). The 12px sub-label and the marker on that fill do not pass; they repeat what the banner says in words | Revisit if PHONE-look fails |
| The 10px tile marker is below AA (4.5:1): `--fog-label` is 3.23:1 on `--surface2` (enabled Again, Play All, Stop) and 3.60:1 on `--surface` (any disabled tile); the 85 % white marker on the `--record` fill is 3.60:1 | On Keep, Again, Play All and Stop it repeats the label. On the Record tile it does not: the marker says RECORD and the label says PUT ME IN, so there the word is carried by the sub-label ("record at cursor": `--text` when enabled, `--muted` on `--surface` at 5.56:1 when disabled, white on `--record` at 4.47:1 during a take) and by the banner | Raise the marker to `--muted`, or drop it |
| A disabled tile's fill is 1.09:1 against the pad well (`--surface` on `--sunken`); its 1px `--fog-line` border, at 1.39:1, is what draws the tile | V3's own quiet-border values; the tiles show as outlined boxes in every Chrome screenshot. A dim phone screen was not checked. `tests/visual.spec.ts` holds the border to at least 1.3:1 against the well | PHONE-look at low brightness; if the tiles vanish, use `--line` (1.81:1) for the disabled border |
| 12px sub-labels and status | Terse, redundant with the large labels | Revisit if PHONE-look fails |

## 7. Not in this look

- The `/web` companion (`ui/src/companion`, DAWN Bridge / legacy Mosh mode) keeps its
  paper look. It is a different page and was left alone on purpose.
- The inert fallback page a build without a staged pad serves
  (`RemoteCompanionServer.cpp`) is unchanged.
- No `-webkit-touch-callout`, `user-select` or `color-scheme` meta was added.
- The stylesheet does carry `color-scheme: dark` on `:root`. The paper pad had
  `color-scheme: light` in the same place; the value was flipped so that what Safari
  draws itself (the Recordings menu's arrow and picker, the number fields, scrollbars)
  is drawn for a dark page. No test asserts it and Chrome cannot show what Safari does
  with it, so those native controls are part of PHONE-look.

## 8. Verification boundary

`tests/visual.spec.ts` asserts computed colours, sizes and font sizes in Chrome at
375x812 and 375x635, and `tests/v3Parity.test.ts` pins the copied values. That is
software evidence. Safe-area insets, the status-bar tint, focus zoom, which of the two
layouts Safari picks, and legibility in a hand are the owner's check on the installed
app with a real phone: `docs/VERIFICATION.md` PHONE-look.
