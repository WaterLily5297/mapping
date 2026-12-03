#!/usr/bin/env python3
"""Build a blind review kit from a generation run: anonymous charts, a rating sheet, a separate key.

    python experiments/v33/eval/blind_review.py --gen GEN_DIR --out KIT_DIR \
        [--methods v32_raw,v32_delivered,skel_raw_v32,skel_raw_arr-dec] [--seed s1] [--include-human] [--osz]

For every song, the chosen methods' charts (one seed) get shuffled letters
("Chart A", "Chart B", ...), with Creator, Tags, Source and ids neutralised so the
file does not reveal the method. Each song folder holds its audio and the charts.
With ``--osz`` each folder is also zipped for import into osu!. These kits contain
copyrighted audio: keep them local and never commit them.

Outputs:
  KIT_DIR/songs/<n>/...           audio + anonymous charts (+ .osz)
  KIT_DIR/ratings.csv             one row per song x chart, to fill in while playing
  KIT_DIR/README.txt              instructions for reviewers
  KIT_DIR.key.json                which letter is which method (next to KIT_DIR, not inside)

``--include-human`` adds the human chart of the same audio as one more anonymous
letter, a calibration control. Failed generations are listed in the key as missing,
never silently dropped. Analyse ratings only after all of them are in:

    python experiments/v33/eval/blind_review.py --score KIT_DIR/ratings.csv --key KIT_DIR.key.json

prints per-method mean ratings and mean rank, averaged within each song first, with
95% bootstrap intervals over songs (several reviewers' CSVs can be given, comma-separated).
"""
from __future__ import annotations

import argparse
import csv
import json
import random
import re
import shutil
import sys
import zipfile
from pathlib import Path

NEUTRAL = {"Creator": "blind", "Tags": "", "Source": "", "BeatmapID": "0", "BeatmapSetID": "-1"}


def anonymise(text: str, version: str, audio_name: str) -> str:
    out, section = [], ""
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            section = s
        elif section == "[Metadata]" and ":" in s:
            key = s.split(":", 1)[0]
            if key == "Version":
                line = f"Version:{version}"
            elif key in NEUTRAL:
                line = f"{key}:{NEUTRAL[key]}"
        elif section == "[General]" and s.startswith("AudioFilename:"):
            line = f"AudioFilename: {audio_name}"
        out.append(line)
    return "\n".join(out) + "\n"


def metadata(text: str, key: str) -> str:
    m = re.search(rf"^{key}:(.*)$", text, re.M)
    return m.group(1).strip() if m else ""


def score(csv_paths: list[str], key_path: str) -> dict:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from chart_metrics import bootstrap_mean
    key = json.loads(Path(key_path).read_text(encoding="utf-8"))
    per_song: dict[str, dict[str, dict[str, list[float]]]] = {}
    for path in csv_paths:
        with open(path, newline="", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                method = key["songs"].get(row["song"], {}).get("charts", {}).get(row["chart"])
                if method is None:
                    continue
                for field in ("music_fit_1to5", "patterns_1to5", "playability_1to5", "rank_within_song"):
                    if (row.get(field) or "").strip():
                        per_song.setdefault(method, {}).setdefault(row["song"], {}).setdefault(field, []).append(float(row[field]))
    summary = {}
    for method, songs in sorted(per_song.items()):
        summary[method] = {field: bootstrap_mean([sum(v[field]) / len(v[field]) for v in songs.values() if field in v])
                           for field in ("music_fit_1to5", "patterns_1to5", "playability_1to5", "rank_within_song")}
    missing = {n: s["missing"] for n, s in key["songs"].items() if s.get("missing")}
    return {"summary": summary, "missing_generations": missing, "reviewer_files": csv_paths}


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--score", default=None, help="filled ratings.csv file(s), comma-separated")
    p.add_argument("--key", default=None)
    p.add_argument("--gen")
    p.add_argument("--out")
    p.add_argument("--methods", default="v32_raw,v32_delivered,skel_raw_v32")
    p.add_argument("--seed", default="s1", help="which generation seed to review (one chart per method)")
    p.add_argument("--include-human", action="store_true")
    p.add_argument("--osz", action="store_true")
    p.add_argument("--shuffle-seed", type=int, default=2026)
    a = p.parse_args()
    if a.score:
        if not a.key:
            raise SystemExit("--score needs --key")
        print(json.dumps(score(a.score.split(","), a.key), indent=1))
        return
    if not (a.gen and a.out):
        raise SystemExit("--gen and --out are required to build a kit")
    gen, out = Path(a.gen), Path(a.out)
    if out.exists():
        raise SystemExit(f"{out} exists; choose a new folder so an old key cannot be mixed up")
    methods = [m for m in a.methods.split(",") if m]
    rng = random.Random(a.shuffle_seed)
    key = {"gen": str(gen.resolve()), "seed": a.seed, "methods": methods, "include_human": a.include_human,
           "shuffle_seed": a.shuffle_seed, "songs": {}}
    rows = []
    cases = sorted((gen / "cases").glob("*.json"))
    order = list(range(len(cases)))
    rng.shuffle(order)  # song numbers do not follow the case order either
    for number, idx in enumerate(order, 1):
        case = json.loads(cases[idx].read_text(encoding="utf-8"))
        entries, missing = [], []
        for m in methods:
            path = case["candidates"].get(f"{m}/{a.seed}")
            if path and Path(path).is_file() and Path(path).stat().st_size:
                entries.append((m, Path(path)))
            else:
                missing.append(m)
        if a.include_human and case.get("reference"):
            entries.append(("human", Path(case["reference"])))
        if not entries:
            key["songs"][str(number)] = {"song": case["song"], "charts": {}, "missing": missing}
            continue
        rng.shuffle(entries)
        folder = out / "songs" / f"{number:02d}"
        folder.mkdir(parents=True)
        audio = Path(case.get("audio") or "")
        if not audio.is_file():  # fall back to the human chart's own audio file
            ref = Path(case.get("reference") or "")
            audio = ref.parent / metadata(ref.read_text(encoding="utf-8-sig"), "AudioFilename") if ref.is_file() else Path("")
        audio_name = f"audio{audio.suffix}" if audio.is_file() else "audio.mp3"
        if audio.is_file():
            shutil.copy(audio, folder / audio_name)
        charts = {}
        for i, (m, path) in enumerate(entries):
            letter = chr(ord("A") + i)
            text = anonymise(path.read_text(encoding="utf-8-sig"), f"Chart {letter}", audio_name)
            title = metadata(text, "Title") or f"Song {number}"
            name = f"{number:02d} - {re.sub(r'[^A-Za-z0-9 ._-]', '_', title)[:40]} [Chart {letter}].osu"
            (folder / name).write_text(text, encoding="utf-8")
            charts[letter] = m
            rows.append({"song": f"{number:02d}", "chart": letter, "music_fit_1to5": "", "patterns_1to5": "",
                         "playability_1to5": "", "rank_within_song": "", "skills_noticed": "", "comments": ""})
        if a.osz:
            with zipfile.ZipFile(out / "songs" / f"{number:02d}.osz", "w", zipfile.ZIP_DEFLATED) as z:
                for f in sorted(folder.iterdir()):
                    z.write(f, f.name)
        key["songs"][f"{number:02d}"] = {"song": case["song"], "charts": charts, "missing": missing,
                                         "audio_found": audio.is_file()}
    with open(out / "ratings.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]) if rows else ["song", "chart"])
        w.writeheader()
        w.writerows(rows)
    (out / "README.txt").write_text(
        "Blind chart review\n\n"
        "Each song folder has several charts of the same audio, named Chart A, B, ...\n"
        "Play or watch all charts of a song before rating it. Rate 1 (bad) to 5 (good):\n"
        "  music_fit: notes follow the music (rhythm, accents, holds on sustained sounds)\n"
        "  patterns: consecutive notes form sensible, intended patterns (jacks, trills, chords, LN)\n"
        "  playability: no broken or unreadable sections for the intended difficulty\n"
        "rank_within_song: 1 = best chart of that song. Jacks, one-hand load or repetition are not\n"
        "errors by themselves; judge whether they fit the music.\n"
        "Do not look for, or ask about, which method made which chart.\n", encoding="utf-8")
    key_path = out.with_name(out.name + ".key.json")
    key_path.write_text(json.dumps(key, indent=1), encoding="utf-8")
    print(f"[blind] {len(key['songs'])} songs, {len(rows)} charts -> {out}; key (keep away from reviewers): {key_path}")


if __name__ == "__main__":
    main()
