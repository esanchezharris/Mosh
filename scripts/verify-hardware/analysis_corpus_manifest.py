#!/usr/bin/env python3
"""Build a manifest for the hidden [.corpus] tag in tests/test_clip_analysis.cpp.

    python3 scripts/verify-hardware/analysis_corpus_manifest.py LIST.txt OUT.csv [--per-pack N] [--total N]
        [--extra path,key,bpm ...]

LIST.txt is one audio path per line (a `find` listing). A file goes in only when its name
carries BOTH a key (key_bakeoff.key_from_name, the app's own rule) and exactly one tempo:
"140bpm" / "140 BPM", else a lone 2-3 digit token between 60 and 200 set off by "_", "-",
" " or brackets ("SOUTHSIDE_130_synth", "VOLTA_..._Ebmin_150_05"). Two candidate tempos
in one name are skipped, never guessed. Files are spread across packs (the folder under
the first of MonsterSamples / packs / Downloads), at most --per-pack each, alternating
major and minor, until --total. The selection is deterministic (sorted, no randomness).

The output is "path,key,bpm" (key "F minor" / "C# major"). Nothing is copied or opened:
names only. Labels are what the pack author wrote; they are not verified.
"""

from __future__ import annotations

import argparse
import re
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from key_bakeoff import key_from_name  # noqa: E402

AUDIO = (".wav", ".mp3", ".aif", ".aiff", ".flac", ".m4a")
BPM_WORD = re.compile(r"(\d{2,3})\s?bpm", re.IGNORECASE)
BPM_TOKEN = re.compile(r"(?:^|[_\-\s\[\(])(\d{2,3})(?=$|[_\-\s\]\)\.])")
SKIP = ("NoComputerArchive", "/Vital/", "Media.localized", "codex_")


def bpm_from_name(name: str) -> float | None:
    stem = Path(name).stem
    words = {int(m) for m in BPM_WORD.findall(stem)}
    if len(words) == 1:
        return float(words.pop())
    if len(words) > 1:
        return None
    tokens = {int(m) for m in BPM_TOKEN.findall(stem) if 60 <= int(m) <= 200}
    return float(tokens.pop()) if len(tokens) == 1 else None


def pack_of(path: str) -> str:
    parts = Path(path).parts
    for anchor in ("MonsterSamples", "packs", "Downloads", "Splice"):
        if anchor in parts:
            i = parts.index(anchor)
            return parts[i + 1] if i + 1 < len(parts) else anchor
    return parts[-2] if len(parts) > 1 else path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("listing")
    ap.add_argument("out")
    ap.add_argument("--per-pack", type=int, default=16)
    ap.add_argument("--total", type=int, default=300)
    ap.add_argument("--extra", action="append", default=[], help="a literal 'path,key,bpm' row to append")
    args = ap.parse_args()

    by_pack: dict[str, list[tuple[str, str, float, bool]]] = defaultdict(list)
    for line in Path(args.listing).read_text(encoding="utf-8").splitlines():
        path = line.strip()
        if not path.lower().endswith(AUDIO) or any(s in path for s in SKIP) or not Path(path).is_file():
            continue
        key = key_from_name(Path(path).name)
        bpm = bpm_from_name(Path(path).name)
        if key is None or bpm is None:
            continue
        by_pack[pack_of(path)].append((path, str(key), bpm, key.minor))

    chosen: list[tuple[str, str, float]] = []
    queues = {}
    for pack, rows in sorted(by_pack.items()):
        rows.sort()
        majors = [r for r in rows if not r[3]]
        minors = [r for r in rows if r[3]]
        pick, i = [], 0
        while len(pick) < args.per_pack and (majors or minors):
            src = majors if (i % 2 == 0 and majors) or not minors else minors
            # spread through the pack rather than taking its first files
            j = (len(src) * 7919 + i * 104729) % len(src) if len(src) > 1 else 0
            pick.append(src.pop(j))
            i += 1
        queues[pack] = pick
    # round-robin across packs until the total
    while len(chosen) < args.total and any(queues.values()):
        for pack in sorted(queues):
            if queues[pack] and len(chosen) < args.total:
                p, k, b, _ = queues[pack].pop(0)
                chosen.append((p, k, b))

    with open(args.out, "w", encoding="utf-8") as out:
        out.write("path,key,bpm\n")
        for p, k, b in chosen:
            out.write(f"{p},{k},{b:g}\n")
        for row in args.extra:
            out.write(row.strip() + "\n")
    print(f"{len(chosen)} labelled files from {sum(1 for q in by_pack)} packs, {len(args.extra)} extra -> {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
