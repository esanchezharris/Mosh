#!/usr/bin/env python3
"""Key bake-off: how often does detect_clip_analysis name the right key on real beats?

    python3 scripts/verify-hardware/key_bakeoff.py <folder of beats> [--keys keys.csv]

For the owner's START-key row in docs/VERIFICATION.md. The key estimator
(src/audio/KeyEstimate.h) is tested on synthesised chords only; this runs the real
command over a folder of real beats whose keys are known and prints, per file and in
total: correct / relative / wrong / none.

  correct    the key that was expected
  relative   its relative major or minor (F minor for A-flat major): the same seven
             notes, so the tuner corrects to the same notes either way
  wrong      any other key
  none       no key was heard although one was expected
  no label   the file's key is not known; what was heard is printed and not counted
  unreadable the file did not import or decode

Where the expected key comes from, first match wins:
  1. --keys FILE, or keys.csv in the folder: one "file name, key" per line, for example
         night drive.mp3, F minor
         drill 140.wav, G#m
     A key is a note (C, F#, Bb, A♭) and a mode (m, min, minor, maj, major; a bare note
     is major). "none" says the beat has no key (drums only): then no key heard is correct.
  2. a key in the file name, read as the app reads it ("drill Fmin 140bpm.wav",
     "Abmaj", "C# minor", "F#m").

How it runs: `Mosh --run-script`, headless, no audio device, in its own
`_harness/key-bakeoff-<pid>` session. Each file is imported onto a new track
(`import_clip`, which copies it into that session's imports folder) and read with
`detect_clip_analysis`. The originals are opened read-only. The session, copies
included, is removed when the run ends unless --keep-session is given. Nothing is
written into the folder, and no service is started.

It measures; it does not judge. The exit code is 0 whenever the run completed, whatever
the tally, and 2 when Mosh could not be run. The tempo heard is printed for reference
and is not scored.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterable, NamedTuple, Optional

REPO = Path(__file__).resolve().parents[2]
AUDIO_SUFFIXES = (".wav", ".mp3", ".aif", ".aiff", ".flac", ".m4a", ".ogg")
TONICS = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
NATURAL_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
# Files per Mosh launch: every import stays on its own track until the run ends.
CHUNK = 20
VERDICTS = ("correct", "relative", "wrong", "none")


class Key(NamedTuple):
    """A pitch class 0..11 (C = 0) and a mode."""
    pc: int
    minor: bool

    def __str__(self) -> str:
        return f"{TONICS[self.pc]} {'minor' if self.minor else 'major'}"


# "none" in a keys file: the beat is known to have no key.
NO_KEY = "no key"


def _pc(letter: str, accidental: str) -> int:
    shift = 1 if accidental in ("#", "♯") else 11 if accidental in ("b", "♭") else 0
    return (NATURAL_PC[letter.upper()] + shift) % 12


_LABEL = re.compile(r"^\s*([A-Ga-g])\s*([#b♯♭]?)\s*[-_ ]?\s*(m|min|minor|maj|major|M)?\s*$")


def parse_key(text: str) -> Optional[Key]:
    """A key as a person writes it in the keys file: "F minor", "Fm", "G#min", "Bb",
    "A♭ major". A bare note is major. None when it is not a key."""
    m = _LABEL.match(text)
    if not m:
        return None
    letter, accidental, word = m.groups()
    # "M" alone is major, "m" alone is minor; written-out modes are case-blind.
    minor = word == "m" or (word is not None and word.lower() in ("min", "minor"))
    return Key(_pc(letter, accidental), minor)


# ui/src/v3/beatSuggest.ts KEY_TOKEN, kept in step by key_bakeoff_test.py's cases.
_NAME_TOKEN = re.compile(
    r"(?:^|[^A-Za-z0-9#♯])([A-Ga-g])([#b♯♭]?)([ _-]?)"
    r"([Mm]inor|MINOR|[Mm]ajor|MAJOR|[Mm]in|MIN|[Mm]aj|MAJ|m)(?![A-Za-z])")


def key_from_name(name: str) -> Optional[Key]:
    """The key in a file name, by the app's own conservative rule (keyFromName): the bare
    "m" needs a capital note and no gap ("F#m"); a lowercase note needs the mode written
    out ("f minor"). "Amen", "Dmitri" and "808" are not keys."""
    for m in _NAME_TOKEN.finditer(name):
        letter, accidental, gap, word = m.groups()
        mode = word if word == "m" else word.lower()
        upper = letter == letter.upper()
        if mode == "m" and (not upper or gap != ""):
            continue
        if not upper and len(mode) < 3:
            continue
        return Key(_pc(letter, accidental), not mode.startswith("maj"))
    return None


def relative(key: Key) -> Key:
    """The other key with the same seven notes: F minor <-> A-flat major."""
    return Key((key.pc + 3) % 12, False) if key.minor else Key((key.pc + 9) % 12, True)


def classify(expected: "Key | str | None", heard: Optional[Key]) -> str:
    """One of VERDICTS, or "no label" when nothing was expected."""
    if expected is None:
        return "no label"
    if expected == NO_KEY:
        return "correct" if heard is None else "wrong"
    if heard is None:
        return "none"
    if heard == expected:
        return "correct"
    return "relative" if heard == relative(expected) else "wrong"


def read_keys_file(path: Path) -> dict[str, "Key | str"]:
    """file name (lower-cased) -> Key, or NO_KEY. Lines that do not parse are reported and
    skipped, never guessed."""
    labels: dict[str, Key | str] = {}
    with path.open(newline="", encoding="utf-8-sig") as handle:
        for number, row in enumerate(csv.reader(handle), start=1):
            cells = [c.strip() for c in row]
            if not cells or not cells[0] or cells[0].startswith("#"):
                continue
            if len(cells) < 2:
                print(f"{path.name}:{number}: no key after the file name, skipped", file=sys.stderr)
                continue
            if cells[1].lower() in ("none", "no key", "-"):
                labels[cells[0].lower()] = NO_KEY
                continue
            key = parse_key(cells[1])
            if key is None:
                if number == 1:      # a header row
                    continue
                print(f"{path.name}:{number}: '{cells[1]}' is not a key, skipped", file=sys.stderr)
                continue
            labels[cells[0].lower()] = key
    return labels


def expected_key(file: Path, labels: dict[str, "Key | str"]) -> "Key | str | None":
    for name in (file.name.lower(), file.stem.lower()):
        if name in labels:
            return labels[name]
    return key_from_name(file.name)


def heard_key(raw: Any) -> Optional[Key]:
    """detect_clip_analysis's `key` ({tonic, mode, ...} or null) as a Key."""
    if not isinstance(raw, dict) or raw.get("tonic") not in TONICS or raw.get("mode") not in ("major", "minor"):
        return None
    return Key(TONICS.index(raw["tonic"]), raw["mode"] == "minor")


def find_binary(explicit: Optional[str]) -> Path:
    if explicit:
        return Path(explicit)
    candidates = [c for c in (
        REPO / "build-macos-arm64/Mosh_artefacts/Debug/Mosh.app/Contents/MacOS/Mosh",
        REPO / "build-macos-arm64-release/Mosh_artefacts/Release/Mosh.app/Contents/MacOS/Mosh",
        Path("/Applications/Mosh.app/Contents/MacOS/Mosh"),
    ) if c.exists()]
    if not candidates:
        sys.exit("Mosh binary not found: build it or pass --bin")
    return max(candidates, key=lambda c: c.stat().st_mtime)


def _env(script: Path, results: Path, session: str) -> dict[str, str]:
    keep = ("HOME", "USER", "LOGNAME", "TMPDIR", "PATH", "SHELL", "LANG", "LC_ALL", "__CF_USER_TEXT_ENCODING")
    env = {name: value for name in keep if (value := os.environ.get(name))}
    env.setdefault("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
    env.update({
        "MOSH_RUN_SCRIPT": str(script),
        "MOSH_RUN_SCRIPT_OUT": str(results),
        "MOSH_SELFTEST_SESSION": session,
        "MOSH_NO_AUDIO": "1",
        "MOSH_ENABLE_SA3": "0",
    })
    return env


def analyse(binary: Path, files: list[Path], session: str, timeout: int) -> list[dict[str, Any]]:
    """One Mosh launch over `files`: for each, {"imported", "error", "bpm", "key"}."""
    commands: list[dict[str, Any]] = []
    for index, file in enumerate(files):
        commands.append({"command": "import_clip", "args": {"file": str(file), "newTrack": True},
                         "capture": {f"C{index}": "clipId"}})
        commands.append({"command": "detect_clip_analysis", "args": {"clipId": f"${{C{index}}}"}})
    with tempfile.TemporaryDirectory(prefix="mosh-key-bakeoff-") as tmp:
        script = Path(tmp) / "script.jsonl"
        results = Path(tmp) / "results.jsonl"
        script.write_text("\n".join(json.dumps(c) for c in commands) + "\n", encoding="utf-8")
        try:
            proc = subprocess.run([str(binary), "--run-script"], env=_env(script, results, session),
                                  capture_output=True, text=True, timeout=timeout)
            text = results.read_text(encoding="utf-8") if results.exists() else proc.stdout
        except subprocess.TimeoutExpired:
            text = results.read_text(encoding="utf-8") if results.exists() else ""
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    out: list[dict[str, Any]] = []
    for index in range(len(files)):
        imported = rows[2 * index] if 2 * index < len(rows) else None
        analysis = rows[2 * index + 1] if 2 * index + 1 < len(rows) else None
        if imported is None or analysis is None:
            out.append({"imported": False, "error": "Mosh stopped before this file", "bpm": 0.0, "key": None})
        elif not imported.get("ok"):
            out.append({"imported": False, "error": str(imported.get("error", "import refused")), "bpm": 0.0, "key": None})
        elif not analysis.get("ok"):
            out.append({"imported": False, "error": str(analysis.get("error", "analysis refused")), "bpm": 0.0, "key": None})
        else:
            data = analysis.get("data") if isinstance(analysis.get("data"), dict) else {}
            bpm = data.get("bpm")
            out.append({"imported": True, "error": None,
                        "bpm": float(bpm) if isinstance(bpm, (int, float)) else 0.0, "key": data.get("key")})
    return out


def remove_session(session: str) -> Optional[str]:
    """Delete the harness session this run made (it holds copies of the beats). Returns a
    line to print when it could not be removed."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import harness_session
    path = harness_session._harness_root() / session.removeprefix("_harness/")
    try:
        harness_session.reset_owned_harness_session(path)
    except (OSError, RuntimeError) as error:
        return f"could not remove {path}: {error}"
    return None if not os.path.lexists(path) else f"still there: {path}"


def list_beats(folder: Path, recursive: bool) -> list[Path]:
    walk: Iterable[Path] = folder.rglob("*") if recursive else folder.iterdir()
    return sorted(p for p in walk if p.is_file() and p.suffix.lower() in AUDIO_SUFFIXES and not p.name.startswith("."))


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run detect_clip_analysis over a folder of beats with known keys.")
    parser.add_argument("folder", type=Path, help="folder of beats (wav, mp3, aiff, flac, m4a, ogg)")
    parser.add_argument("--keys", type=Path, help='"file name, key" per line (default: keys.csv in the folder)')
    parser.add_argument("--bin", help="Mosh binary (default: the newest local build, else /Applications)")
    parser.add_argument("--recursive", action="store_true", help="also read sub-folders")
    parser.add_argument("--json", type=Path, help="also write the rows and the tally here")
    parser.add_argument("--keep-session", action="store_true", help="leave the harness session (and its copies) in place")
    args = parser.parse_args(argv)

    folder = args.folder.expanduser().resolve()
    if not folder.is_dir():
        print(f"not a folder: {folder}", file=sys.stderr)
        return 2
    keys_path = args.keys.expanduser() if args.keys else folder / "keys.csv"
    if args.keys and not keys_path.is_file():
        print(f"no such keys file: {keys_path}", file=sys.stderr)
        return 2
    labels = read_keys_file(keys_path) if keys_path.is_file() else {}
    files = list_beats(folder, args.recursive)
    if not files:
        print(f"no audio files in {folder}", file=sys.stderr)
        return 2
    binary = find_binary(args.bin)
    if not binary.exists():
        print(f"no such binary: {binary}", file=sys.stderr)
        return 2

    session = f"_harness/key-bakeoff-{os.getpid()}"
    print(f"binary  {binary}")
    print(f"folder  {folder}  ({len(files)} file(s), {len(labels)} label(s) from {keys_path.name})"
          if labels else f"folder  {folder}  ({len(files)} file(s), keys read from the file names)")
    rows: list[dict[str, Any]] = []
    try:
        for start in range(0, len(files), CHUNK):
            chunk = files[start:start + CHUNK]
            for file, result in zip(chunk, analyse(binary, chunk, session, timeout=120 + 30 * len(chunk))):
                expected = expected_key(file, labels)
                heard = heard_key(result["key"]) if result["imported"] else None
                verdict = classify(expected, heard) if result["imported"] else "unreadable"
                detail = result["key"] if isinstance(result["key"], dict) else {}
                rows.append({
                    "file": file.name, "verdict": verdict,
                    "expected": None if expected is None else str(expected),
                    "heard": None if heard is None else str(heard),
                    "confidence": detail.get("confidence"), "margin": detail.get("margin"),
                    "bpm": result["bpm"], "error": result["error"],
                })
    finally:
        if not args.keep_session:
            if (problem := remove_session(session)):
                print(problem, file=sys.stderr)

    if all(row["verdict"] == "unreadable" for row in rows):
        for row in rows[:5]:
            print(f"  {row['file']}: {row['error']}", file=sys.stderr)
        print("nothing could be read: is this binary built with detect_clip_analysis?", file=sys.stderr)
        return 2

    width = min(48, max(len(row["file"]) for row in rows))
    print()
    print(f"{'file':<{width}}  {'verdict':<10}  {'expected':<9}  {'heard':<9}  {'conf':>5}  {'margin':>6}  {'bpm':>6}")
    for row in rows:
        number = lambda value, places: f"{value:.{places}f}" if isinstance(value, (int, float)) else "-"
        print(f"{row['file'][:width]:<{width}}  {row['verdict']:<10}  {row['expected'] or '-':<9}  "
              f"{row['heard'] or '-':<9}  {number(row['confidence'], 2):>5}  {number(row['margin'], 2):>6}  "
              f"{number(row['bpm'] or None, 1):>6}" + (f"  {row['error']}" if row["error"] else ""))

    tally = {verdict: sum(1 for row in rows if row["verdict"] == verdict) for verdict in VERDICTS}
    labelled = sum(tally.values())
    unlabelled = sum(1 for row in rows if row["verdict"] == "no label")
    unreadable = sum(1 for row in rows if row["verdict"] == "unreadable")
    print()
    print(f"labelled {labelled}: correct {tally['correct']}, relative {tally['relative']}, "
          f"wrong {tally['wrong']}, none {tally['none']}")
    if labelled:
        usable = tally["correct"] + tally["relative"]
        print(f"same notes as the expected key (correct + relative): {usable}/{labelled}")
    if unlabelled:
        print(f"no label: {unlabelled} (add them to keys.csv to count them)")
    if unreadable:
        print(f"unreadable: {unreadable}")
    if args.json:
        args.json.write_text(json.dumps({"binary": str(binary), "folder": str(folder), "tally": tally,
                                         "noLabel": unlabelled, "unreadable": unreadable, "rows": rows}, indent=2) + "\n",
                             encoding="utf-8")
        print(f"wrote {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
