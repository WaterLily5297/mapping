#!/usr/bin/env python3
"""Audit how an existing osu!mania corpus would actually be used, then split it by group.

    python experiments/v33/data/audit.py --dataset LORA_DATASET_DIR --out OUT_DIR [--seed 33]
    python experiments/v33/data/audit.py --scan SONGS_DIR --out OUT_DIR

``--dataset`` reads a folder made by ``maniamap lora-dataset`` (manifest.json + data/).
``--scan`` walks folders of ``.osu`` files and their audio (``.osz`` archives are not
unpacked; extract them first). Standard library only; ``ffprobe``/``ffmpeg`` and numpy
are used when present for audio facts and content matching, and the report says when
they were missing.

Outputs in OUT_DIR:
  audit.json        counts, coverage, problems and group statistics
  charts.jsonl      one row per chart with hashes, stats, groups and exclusion reasons
  split.json        recording/song/family components assigned to train/dev/final
  splits/<name>/manifest.json   maniamap lora-dataset manifests per split (admitted charts only)

Grouping never relies on one signal. Charts are joined when they share audio bytes,
decoded audio content (when measurable), a normalised artist+title, a mapset id, or a
near-identical onset pattern with the same key count. Joined charts form one component
and the whole component goes to one split. Windowing happens later, inside the trainer.
Normalised titles over-join different recordings of the same song on purpose: that is
the conservative choice for leakage; the report shows how much it costs.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import statistics
import subprocess
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from skeleton import ChartFormatError, extract_skeleton, parse_osu, replay  # noqa: E402

AUDIO_EXT = {".mp3", ".ogg", ".wav", ".flac", ".m4a"}
WINDOW_MS = 16376  # V32 src_seq_len 2048 frames, hop 128 @ 16 kHz
TGT_SEQ_LEN = 2560
TOKENS = {"head": 6, "release": 4, "sustain": 3}  # V32 mania grammar, types_first=False, hitsounds on


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_text(s: str | None) -> str:
    s = unicodedata.normalize("NFKC", s or "").lower()
    s = re.sub(r"\((tv size|short ver\.?|cut ver\.?|game ver\.?|extended( mix)?|sped up ver\.?)\)", "", s)
    s = re.sub(r"[\s\-_~!?.,'\"()\[\]{}:;/\\]+", "", s)
    return s


class UnionFind:
    def __init__(self):
        self.parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


def probe(path: Path) -> dict:
    if not shutil.which("ffprobe"):
        return {}
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                        "stream=sample_rate,channels:format=duration", "-of", "json", str(path)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        return {"error": r.stderr.strip()[:200]}
    d = json.loads(r.stdout or "{}")
    s = (d.get("streams") or [{}])[0]
    return {"duration_ms": round(float(d.get("format", {}).get("duration", 0)) * 1000),
            "sample_rate": int(s.get("sample_rate", 0) or 0), "channels": int(s.get("channels", 0) or 0)}


def envelope(path: Path, rate: int = 8000, hop: int = 400):
    """Log-energy onset envelope at 20 Hz, or None without ffmpeg/numpy."""
    try:
        import numpy as np
    except ImportError:
        return None
    if not shutil.which("ffmpeg"):
        return None
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(rate), "-f", "s16le", "-"],
                       capture_output=True)
    if r.returncode != 0 or not r.stdout:
        return None
    x = np.frombuffer(r.stdout, dtype=np.int16).astype(np.float32) / 32768
    n = len(x) // hop
    if n < 40:
        return None
    e = np.log1p(100 * (x[: n * hop].reshape(n, hop) ** 2).mean(1))
    d = np.maximum(np.diff(e, prepend=e[0]), 0)
    return (d - d.mean()) / (d.std() + 1e-9)


def content_match(a, b, max_lag: int = 600) -> tuple[float, int]:
    """Best normalised correlation of two envelopes over +-30 s lags (score, lag in ms)."""
    import numpy as np
    best, lag_best = -1.0, 0
    la, lb = len(a), len(b)
    for lag in range(-min(max_lag, lb - 40), min(max_lag, la - 40) + 1, 1):
        if lag >= 0:
            x, y = a[lag:], b
        else:
            x, y = a, b[-lag:]
        m = min(len(x), len(y))
        if m < 200:
            continue
        c = float(np.dot(x[:m], y[:m]) / m)
        if c > best:
            best, lag_best = c, lag
    return best, lag_best * 50


def token_windows(skeleton, stride_ms: int = 1000, sustain: int = 8000) -> dict:
    """Estimated MAP tokens per 16.4 s window (beat/timing and special tokens excluded)."""
    events = skeleton.events(sustain)
    if not events:
        return {"windows": 0}
    times = [(e.time, TOKENS[e.kind]) for e in events]
    start, end = times[0][0], times[-1][0]
    counts, j0 = [], 0
    t = start
    while t <= end:
        while j0 < len(times) and times[j0][0] < t:
            j0 += 1
        total, j = 0, j0
        while j < len(times) and times[j][0] < t + WINDOW_MS:
            total += times[j][1]
            j += 1
        counts.append(total)
        t += stride_ms
    return {"windows": len(counts), "max": max(counts), "p95": sorted(counts)[int(0.95 * (len(counts) - 1))],
            "over_2400": sum(c > 2400 for c in counts), "over_2048": sum(c > 2048 for c in counts)}


def chart_stats(chart, skeleton) -> dict:
    objs = sorted(chart.objects, key=lambda o: (o.time, o.column))
    if not objs:
        return {"notes": 0}
    by_time = defaultdict(list)
    for o in chart.objects:
        by_time[o.time].append(o)
    times = sorted(by_time)
    jacks = sum(len({o.column for o in by_time[a]} & {o.column for o in by_time[b]}) for a, b in zip(times, times[1:]))
    chord_sizes = Counter(len(v) for v in by_time.values())
    # file order inside chords: does it ascend by column? (upstream keeps file order in tokens)
    multi = [sorted(v, key=lambda o: o.index) for v in by_time.values() if len(v) > 1]
    ascending = sum(1 for v in multi if [o.column for o in v] == sorted(o.column for o in v))
    span = max(1, (max(o.end or o.time for o in objs) - objs[0].time)) / 1000
    return {
        "notes": len(objs), "holds": sum(o.end is not None for o in objs),
        "ln_ratio": round(sum(o.end is not None for o in objs) / len(objs), 4),
        "nps": round(len(objs) / span, 3), "first_ms": objs[0].time, "last_ms": max(o.end or o.time for o in objs),
        "jack_per_note": round(jacks / len(objs), 4),
        "chord_share": round(sum(n * c for n, c in chord_sizes.items() if n > 1) / len(objs), 4),
        "max_chord": max(chord_sizes), "chords_multi": len(multi),
        "chord_file_order_ascending": round(ascending / len(multi), 4) if multi else None,
    }


def load_dataset(root: Path) -> list[dict]:
    root = root.resolve()  # absolute paths in charts.jsonl, so later tools can run from anywhere
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    rows = []
    for m in manifest["beatmaps"]:
        d = root / "data" / m["BeatmapSetFolder"]
        rows.append({"osu": d / m["BeatmapFile"], "audio": d / m["AudioFile"], "manifest": m})
    return rows


def scan(root: Path) -> list[dict]:
    root = root.resolve()
    rows = []
    for osu in sorted(root.rglob("*.osu")):
        rows.append({"osu": osu, "audio": None, "manifest": None})
    return rows


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--dataset")
    src.add_argument("--scan")
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, default=33)
    p.add_argument("--dev", type=float, default=0.15)
    p.add_argument("--final", type=float, default=0.15)
    p.add_argument("--keys", default="4,7", help="key counts admitted to the first experiments")
    p.add_argument("--no-content-match", action="store_true")
    p.add_argument("--onset-jaccard", type=float, default=0.9)
    a = p.parse_args()

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    rows = load_dataset(Path(a.dataset)) if a.dataset else scan(Path(a.scan))
    admitted_keys = {int(k) for k in a.keys.split(",") if k}
    charts, problems = [], Counter()
    audio_cache: dict[str, dict] = {}
    envelopes = {}
    tools = {"ffprobe": bool(shutil.which("ffprobe")), "ffmpeg": bool(shutil.which("ffmpeg"))}
    try:
        import numpy  # noqa: F401
        tools["numpy"] = True
    except ImportError:
        tools["numpy"] = False

    for i, r in enumerate(rows):
        osu_path: Path = r["osu"]
        row = {"chart_id": f"c{i:06d}", "osu": str(osu_path), "exclude": []}
        try:
            raw = osu_path.read_bytes()
            text = raw.decode("utf-8-sig", errors="replace")
            chart = parse_osu(text, invalid="report")
        except ChartFormatError as e:
            problems["not_mania_or_unparsable"] += 1
            row["exclude"].append(f"parse: {e}")
            charts.append(row)
            continue
        except OSError as e:
            problems["osu_unreadable"] += 1
            row["exclude"].append(f"read: {e}")
            charts.append(row)
            continue
        meta = chart.metadata
        sk, assignment = extract_skeleton(chart)
        rep = replay(sk, assignment)
        m = r["manifest"] or {}
        row |= {
            "osu_sha256": sha256_bytes(raw), "keys": chart.keys, "special_style": chart.special_style,
            "title": meta.get("Title"), "artist": meta.get("Artist"), "creator": meta.get("Creator"),
            "version": meta.get("Version"), "beatmap_id": meta.get("BeatmapID"), "set_id": meta.get("BeatmapSetID"),
            "source": m.get("Source", "unknown" if r["manifest"] is None else "original"),
            "tags": m.get("OmdbTags"), "skeleton": sk.fingerprint(),
            "stats": chart_stats(chart, sk), "tokens": token_windows(sk),
            "invalid_objects": len(meta.get("invalid_objects", [])), "state_violations": len(rep.violations),
        }
        audio_path = r["audio"] or (osu_path.parent / (meta.get("AudioFilename") or ""))
        if not meta.get("AudioFilename") and r["audio"] is None:
            row["exclude"].append("no AudioFilename")
        elif not audio_path.is_file():
            problems["audio_missing"] += 1
            row["exclude"].append("audio missing")
        else:
            key = str(audio_path.resolve())
            if key not in audio_cache:
                info = {"sha256": sha256_file(audio_path), **probe(audio_path)}
                audio_cache[key] = info
                if not a.no_content_match:
                    env = envelope(audio_path)
                    if env is not None:
                        envelopes[info["sha256"]] = env
            info = audio_cache[key]
            row["audio"] = key
            row["audio_sha256"] = info["sha256"]
            row["audio_info"] = {k: v for k, v in info.items() if k != "sha256"}
            dur = info.get("duration_ms")
            if dur and row["stats"].get("last_ms", 0) > dur + 1000:
                problems["chart_longer_than_audio"] += 1
                row["exclude"].append("chart extends past the audio (wrong audio or cut?)")
            if dur and row["stats"].get("first_ms", 0) < -50:
                problems["negative_first_note"] += 1
        if row.get("keys") not in admitted_keys:
            row["exclude"].append(f"keys {row.get('keys')} outside first scope {sorted(admitted_keys)}")
        if row.get("source") not in ("original", "unknown"):
            row["exclude"].append(f"derived copy: {row['source']}")
        if row.get("special_style"):
            row["exclude"].append("SpecialStyle layout (scratch) needs an explicit layout before use")
        if row.get("invalid_objects"):
            row["exclude"].append("unrepresentable objects")
        if row.get("state_violations"):
            row["exclude"].append("state-machine violations (inspect: overlap or legitimate rule gap)")
        if row.get("stats", {}).get("notes", 0) == 0:
            row["exclude"].append("no notes")
        charts.append(row)

    # upstream MMRS loads one audio file per beatmapset folder, so a chart whose own
    # AudioFile differs from the set's first one would be trained on the wrong audio
    by_folder: dict[str, list[dict]] = {}
    for c in charts:
        if c.get("audio_sha256"):
            by_folder.setdefault(str(Path(c["osu"]).parent), []).append(c)
    multi_audio_sets = []
    for folder, group in sorted(by_folder.items()):
        shas = Counter(c["audio_sha256"] for c in group)
        if len(shas) > 1:
            keep = shas.most_common(1)[0][0]
            multi_audio_sets.append({"folder": folder, "audio_files": len(shas), "charts": len(group)})
            for c in group:
                if c["audio_sha256"] != keep:
                    c["exclude"].append("set has several audio files; upstream loads one per set")
                    problems["multi_audio_set_chart"] += 1

    # ------------------------------------------------------------------ grouping
    uf = UnionFind()
    relations = Counter()
    valid = [c for c in charts if "keys" in c]
    for c in valid:
        uf.find(c["chart_id"])
    def join(group_key, kind):
        first = {}
        for c in valid:
            k = group_key(c)
            if not k:
                continue
            if k in first:
                if uf.find(first[k]) != uf.find(c["chart_id"]):
                    relations[kind] += 1
                uf.union(first[k], c["chart_id"])
            else:
                first[k] = c["chart_id"]
    join(lambda c: c.get("audio_sha256"), "same_audio_bytes")
    join(lambda c: (c.get("set_id") or "") if (c.get("set_id") or "-1") not in ("-1", "0", "") else None, "same_mapset_id")
    join(lambda c: (norm_text(c.get("artist")) + "|" + norm_text(c.get("title"))) if c.get("title") else None, "same_normalised_song")
    join(lambda c: c.get("skeleton"), "identical_skeleton")

    # near-identical onset patterns (edited copies, re-uploads) within key count
    by_keys = defaultdict(list)
    onsets = {}
    for c in valid:
        if c.get("stats", {}).get("notes"):
            chart = parse_osu(Path(c["osu"]).read_text(encoding="utf-8-sig", errors="replace"), invalid="report")
            onsets[c["chart_id"]] = {o.time // 5 for o in chart.objects}
            by_keys[c["keys"]].append(c["chart_id"])
    for ids in by_keys.values():
        for x in range(len(ids)):
            for y in range(x + 1, len(ids)):
                A, B = onsets[ids[x]], onsets[ids[y]]
                if min(len(A), len(B)) / max(len(A), len(B)) < a.onset_jaccard:
                    continue
                if len(A & B) / len(A | B) >= a.onset_jaccard and uf.find(ids[x]) != uf.find(ids[y]):
                    uf.union(ids[x], ids[y])
                    relations["near_identical_onsets"] += 1

    # decoded-content matches between different audio files (other encodes / cuts)
    content_pairs = []
    hashes = sorted(envelopes)
    if len(hashes) <= 400:  # O(n^2) correlation; bigger corpora need a blocking key
        for x in range(len(hashes)):
            for y in range(x + 1, len(hashes)):
                score, lag = content_match(envelopes[hashes[x]], envelopes[hashes[y]])
                if score >= 0.6:
                    content_pairs.append({"a": hashes[x], "b": hashes[y], "score": round(score, 3), "lag_ms": lag})
        by_hash = defaultdict(list)
        for c in valid:
            if c.get("audio_sha256"):
                by_hash[c["audio_sha256"]].append(c["chart_id"])
        for pr in content_pairs:
            if by_hash[pr["a"]] and by_hash[pr["b"]] and uf.find(by_hash[pr["a"]][0]) != uf.find(by_hash[pr["b"]][0]):
                relations["same_audio_content"] += 1
                uf.union(by_hash[pr["a"]][0], by_hash[pr["b"]][0])

    components = defaultdict(list)
    for c in valid:
        components[uf.find(c["chart_id"])].append(c)
    for comp, members in components.items():
        for c in members:
            c["component"] = comp

    # ------------------------------------------------------------------ split (components, not windows)
    order = sorted(components, key=lambda k: hashlib.sha256(f"{a.seed}:{sorted(c['osu_sha256'] for c in components[k])[0]}".encode()).hexdigest())
    admitted = lambda c: not c["exclude"]  # noqa: E731
    total = sum(1 for c in valid if admitted(c))
    split_of, counts = {}, Counter()
    for k in order:
        n = sum(1 for c in components[k] if admitted(c))
        if counts["dev"] + n <= a.dev * total and n:
            name = "dev"
        elif counts["final"] + n <= a.final * total and n:
            name = "final"
        else:
            name = "train"
        split_of[k] = name
        counts[name] += n
    for c in valid:
        c["split"] = split_of[c["component"]]

    # ------------------------------------------------------------------ write
    with open(out / "charts.jsonl", "w", encoding="utf-8") as f:
        for c in charts:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    adm = [c for c in valid if admitted(c)]
    def dist(vals):
        vals = [v for v in vals if v is not None]
        if not vals:
            return None
        q = sorted(vals)
        return {"n": len(q), "min": q[0], "p25": q[len(q) // 4], "median": q[len(q) // 2], "p75": q[3 * len(q) // 4], "max": q[-1]}
    audit = {
        "tools": tools, "input": a.dataset or a.scan, "charts_found": len(rows), "parsed": len(valid),
        "admitted_first_scope": len(adm), "problems": dict(problems), "relations_joined": dict(relations),
        "unique_audio_files": len({c.get("audio_sha256") for c in valid if c.get("audio_sha256")}),
        "components": len(components),
        "components_admitted": len({c["component"] for c in adm}),
        "exclusion_reasons": dict(Counter(r.split(":")[0] for c in charts for r in c["exclude"])),
        "keys_all": dict(Counter(c["keys"] for c in valid)), "keys_admitted": dict(Counter(c["keys"] for c in adm)),
        "special_style": sum(1 for c in valid if c.get("special_style")),
        "sources": dict(Counter(c.get("source") for c in valid)),
        "splits_admitted": dict(Counter(c["split"] for c in adm)),
        "split_components": dict(Counter(split_of[k] for k in split_of)),
        "per_keys": {
            k: {"charts": len(g), "components": len({c["component"] for c in g}),
                "nps": dist([c["stats"].get("nps") for c in g]), "ln_ratio": dist([c["stats"].get("ln_ratio") for c in g]),
                "jack_per_note": dist([c["stats"].get("jack_per_note") for c in g]),
                "chord_share": dist([c["stats"].get("chord_share") for c in g]),
                "charts_with_window_over_2048_map_tokens": sum(1 for c in g if c["tokens"].get("over_2048")),
                "chord_file_order_ascending": dist([c["stats"].get("chord_file_order_ascending") for c in g])}
            for k, g in sorted(((k, [c for c in adm if c["keys"] == k]) for k in {c["keys"] for c in adm}))
        },
        "tags_admitted": dict(Counter(t for c in adm for t in (c.get("tags") or [])).most_common(40)),
        "audio_sample_rates": dict(Counter(c.get("audio_info", {}).get("sample_rate") for c in valid if c.get("audio_info"))),
        "content_pairs": content_pairs[:200],
        "multi_audio_sets": multi_audio_sets,
        "split_warnings": [f"{n} has no admitted charts: components are too large or too few for the requested"
                           f" fraction; add independent recordings rather than splitting a component"
                           for n in ("dev", "final") if not counts[n]],
        "notes": [
            "token estimates count MAP groups only; timing, special and prompt tokens also use the 2560 budget,"
            " and upstream ends a truncated window with an EOS label (data_utils.SequenceDatasetMixin._pad_and_split_token_sequence)",
            "same_normalised_song joins different recordings of one song on purpose (conservative leakage control)",
            "absence from this corpus does not mean absence from V32 pretraining",
        ],
    }
    (out / "audit.json").write_text(json.dumps(audit, indent=2, ensure_ascii=False), encoding="utf-8")
    split_doc = {"seed": a.seed, "dev_fraction": a.dev, "final_fraction": a.final, "unit": "component",
                 "components": {k: {"split": split_of[k], "charts": [c["chart_id"] for c in components[k]]} for k in order}}
    (out / "split.json").write_text(json.dumps(split_doc, indent=1), encoding="utf-8")
    if a.dataset:
        for name in ("train", "dev", "final"):
            entries = [c for c in adm if c["split"] == name]
            ms = [next(r["manifest"] for r in rows if str(r["osu"]) == c["osu"]) for c in entries]
            d = out / "splits" / name
            d.mkdir(parents=True, exist_ok=True)
            (d / "manifest.json").write_text(json.dumps({"source_dataset": str(Path(a.dataset).resolve()),
                                                         "split": name, "beatmaps": ms}, indent=1), encoding="utf-8")
            # an MMRS-shaped folder per split: data/<set folder> links back to the source dataset;
            # build metadata.parquet with scripts/lora/build_metadata.py <split dir>
            (d / "data").mkdir(exist_ok=True)
            for folder in sorted({m["BeatmapSetFolder"] for m in ms}):
                link = d / "data" / folder
                if not link.exists():
                    link.symlink_to((Path(a.dataset) / "data" / folder).resolve(), target_is_directory=True)
    print(json.dumps({k: audit[k] for k in ("charts_found", "parsed", "admitted_first_scope", "components_admitted",
                                            "problems", "relations_joined", "splits_admitted", "keys_all")}, indent=1))


if __name__ == "__main__":
    main()
