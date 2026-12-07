"""Synthetic osu!mania charts for tests and for exercising the audit without Ranked data.

Every chart here is generated from a seed with ``random.Random`` (deterministic). They are
fixtures for the codec's edge cases, not training data, and say nothing about chart quality
or about the error rates of real charts.
"""
from __future__ import annotations

import math
import random
from fractions import Fraction

from gridcodec import x_of  # V33 lane mapping, re-exported by gridcodec


def osu_text(keys: int, timing: list[str], objects: list[str], newline: str = "\r\n",
             title: str = "synthetic") -> str:
    lines = [
        "osu file format v14", "", "[General]", "AudioFilename: audio.mp3", "AudioLeadIn: 0",
        "PreviewTime: -1", "Mode: 3", "", "[Editor]", "BeatDivisor: 4", "",
        "[Metadata]", f"Title:{title}", "Artist:fixture", "Creator:beatgrid-tests", f"Version:{keys}K",
        "BeatmapID:0", "BeatmapSetID:-1", "",
        "[Difficulty]", "HPDrainRate:8", f"CircleSize:{keys}", "OverallDifficulty:8", "ApproachRate:5",
        "SliderMultiplier:1.4", "SliderTickRate:1", "",
        "[Events]", "//Background and Video events", "", "[TimingPoints]", *timing, "", "",
        "[HitObjects]", *objects,
    ]
    return newline.join(lines) + newline


def tap(keys: int, lane: int, t: int, sound: int = 0, sample: str = "0:0:0:0:") -> str:
    return f"{x_of(lane, keys)},192,{t},1,{sound},{sample}"


def ln(keys: int, lane: int, t: int, end: int, sound: int = 0, sample: str = "0:0:0:0:") -> str:
    return f"{x_of(lane, keys)},192,{t},128,{sound},{end}:{sample}"


def red(t, beat_ms, meter: int = 4) -> str:
    return f"{t},{beat_ms},{meter},2,0,60,1,0"


def green(t, sv: float) -> str:
    return f"{t},{-100 / sv:g},4,2,0,60,0,0"


SUBDIVISIONS = (1, 2, 3, 4, 6, 8, 12, 16, 32)


def random_chart(keys: int, seed: int, beats: int = 96, tempo_changes: int = 2,
                 off_grid: float = 0.05, ln_share: float = 0.25, chord_share: float = 0.3,
                 lead_in: bool = True) -> str:
    """A legal random chart (no overlaps, no duplicates) with tempo changes and edge cases.

    Red lines use non-integer beat lengths and a non-zero, possibly fractional, offset;
    green SV lines and hitsounds are sprinkled in so pass-through can be checked. Notes sit
    on 1/1 to 1/32 subdivisions computed in exact arithmetic and rounded half-up to ms, and a
    share ``off_grid`` of them is moved 1-9 ms off the grid.
    """
    rng = random.Random(seed)
    bpms = [rng.choice([120, 150, 174, 181.5, 200, 222.22]) for _ in range(tempo_changes + 1)]
    offset = Fraction(rng.choice([0, 37, 1234, -60, "512.5"]))
    timing, segments, t0 = [], [], offset
    seg_beats = max(4, beats // len(bpms))
    for i, bpm in enumerate(bpms):
        beat_ms = Fraction(60000) / Fraction(str(bpm))
        written = f"{float(beat_ms):.12f}".rstrip("0").rstrip(".")
        exact = Fraction(written)
        meter = rng.choice([4, 4, 3, 7])
        timing.append(red(f"{float(t0):g}" if t0.denominator != 1 else str(int(t0)), written, meter))
        if rng.random() < 0.7:
            timing.append(green(int(t0) + 1, rng.choice([0.5, 0.8, 1.2, 2.0])))
        segments.append((Fraction(f"{float(t0):g}") if t0.denominator != 1 else t0, exact))
        # a partial bar before the next red line, plus a fractional beat
        t0 = t0 + exact * seg_beats + exact * Fraction(rng.choice([0, 1, 3]), 4)
    end_ms = t0
    occupied: dict[int, int] = {}  # lane -> last busy ms (release or tap time)
    objects: list[str] = []
    seg, pos = 0, Fraction(-2 if lead_in else 0)  # pos: beats from the current anchor
    guard = 0
    while guard < 100000:
        guard += 1
        anchor, beat_ms = segments[seg]
        div = rng.choice(SUBDIVISIONS)
        # next point on this note's own 1/div grid, so authored notes sit on a real snap
        pos = Fraction(math.floor(pos * div) + rng.choice([1, 1, 2, 3]), div)
        t = anchor + pos * beat_ms
        if seg + 1 < len(segments) and t >= segments[seg + 1][0]:
            seg, pos = seg + 1, Fraction(0)  # authored notes restart on the new red line
            anchor, beat_ms = segments[seg]
            t = anchor
        if t >= end_ms:
            break
        ms = int((t + Fraction(1, 2)) // 1)
        if rng.random() < off_grid:
            ms += rng.choice([-1, 1]) * rng.randint(1, 9)
        size = 1 + (rng.random() < chord_share) * rng.randint(1, max(1, keys // 2))
        free = [c for c in range(keys) if occupied.get(c, -10**9) < ms]
        rng.shuffle(free)
        for lane in sorted(free[:size]):
            if rng.random() < ln_share:
                length = int(beat_ms * Fraction(rng.choice([1, 2, 3, 4, 8]), 4)) + rng.choice([0, 0, 1, -1])
                length = max(1, length)
                objects.append(ln(keys, lane, ms, ms + length, rng.choice([0, 0, 2, 8]), "1:0:0:0:"))
                occupied[lane] = ms + length
            else:
                objects.append(tap(keys, lane, ms, rng.choice([0, 0, 4])))
                occupied[lane] = ms
    rng.shuffle(objects)  # file order must not matter
    return osu_text(keys, timing, objects, title=f"random-{keys}k-{seed}")
