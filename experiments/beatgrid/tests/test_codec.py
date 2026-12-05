"""Beat-grid codec: exact round trip, beat clock edge cases, dense view and window boundaries.

Standard library only. Charts are synthetic fixtures (lib/synth.py or written inline); they
are not Ranked data and say nothing about real error rates.
"""
from __future__ import annotations

import sys
import unittest
from fractions import Fraction
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))

import gridcodec as G  # noqa: E402
from beatclock import BeatClock, TimingError, red_segments  # noqa: E402
from synth import green, ln, osu_text, random_chart, red, tap  # noqa: E402


def chart(keys, timing, objects, newline="\r\n"):
    return G.parse_exact(osu_text(keys, timing, objects, newline))


def heads(grid):
    return {g.id: g.head for g in grid.events}


class ExactRoundTrip(unittest.TestCase):
    def test_random_4k_7k_10k_bytes_and_events(self):
        for keys in (4, 7, 10):
            for seed in range(4):
                text = random_chart(keys, seed)
                with self.subTest(keys=keys, seed=seed):
                    c = G.parse_exact(text)
                    self.assertEqual(G.write_osu(c, c.events), text)  # byte-identical, CRLF kept
                    for tpb in (24, 48):
                        g = G.encode(c, tpb)
                        self.assertEqual(G.multiset(G.decode(g)), G.multiset(c.events))
                        dense = G.build_dense(g)
                        self.assertEqual(G.multiset(G.roundtrip_dense(c, g, dense)), G.multiset(c.events))
                        # .osu written from decoded events equals the source bytes
                        by_id = {e.id: e for e in c.events}
                        dec = tuple(G.Event(e.id, e.time, e.lane, e.release, by_id[e.id].src) for e in G.decode(g))
                        self.assertEqual(G.write_osu(c, dec), text)

    def test_passthrough_keeps_sv_and_hitsounds_of_changed_objects(self):
        text = osu_text(4, [red(0, 500), green(250, 0.5)], [tap(4, 0, 0, 8, "1:2:0:0:"), ln(4, 1, 500, 900, 2, "2:0:0:0:")], "\n")
        c = G.parse_exact(text)
        moved = tuple(G.Event(e.id, e.time, 3 - e.lane, e.release, e.src) for e in c.events)
        out = G.write_osu(c, moved)
        self.assertIn("0,-200,4,2,0,60,0,0", out)
        self.assertIn(",192,0,1,8,1:2:0:0:", out)
        self.assertIn(",192,500,128,2,900:2:0:0:0:", out)
        self.assertEqual(G.multiset(G.parse_exact(out).events), G.multiset(moved))

    def test_deterministic_and_independent_of_file_order(self):
        objs = [tap(7, 3, 1000), ln(7, 0, 1000, 1600), tap(7, 6, 1250), tap(7, 2, 1125)]
        a = G.encode(chart(7, [red(1000, 500)], objs), 24)
        b = G.encode(chart(7, [red(1000, 500)], list(reversed(objs))), 24)
        strip = lambda g: [x[:5] for x in g.to_json()["events"]]  # noqa: E731  (drop src only)
        self.assertEqual(strip(a), strip(b))
        self.assertEqual(G.dumps(a), G.dumps(G.encode(chart(7, [red(1000, 500)], objs), 24)))


class BeatClockRules(unittest.TestCase):
    def clock(self, timing, tpb=24):
        segs, _ = red_segments(osu_text(4, timing, []))
        return BeatClock(segs, tpb)

    def test_tempo_change_at_before_after_event(self):
        c = self.clock([red(0, 500), red(1000, 400)])
        self.assertEqual((c.quantize(1000).seg, c.quantize(1000).tick), (1, 0))
        self.assertEqual(c.quantize(999).seg, 0)
        self.assertEqual(c.quantize(1001).seg, 1)
        self.assertEqual(c.quantize(1001).residual, 1)

    def test_fractional_anchor_ownership_tolerance(self):
        # redLineAt: a red line at 1000.5 owns t=1000 (1000.5 <= 1000 + 0.5)
        c = self.clock([red(0, 500), red("1000.5", 400)])
        p = c.quantize(1000)
        self.assertEqual(p.seg, 1)
        self.assertEqual(p.tick, 0)
        self.assertEqual(c.time_of(p), 1000)
        self.assertEqual(c.quantize(999).seg, 0)

    def test_nearest_tick_in_next_segment_falls_back_to_floor(self):
        # one tick per beat (500 ms) makes the boundary case easy to see
        c = self.clock([red(0, 500), red(1200, 300)], tpb=1)
        p = c.quantize(1199)  # nearest tick 2 (1000 ms); owned by segment 0
        self.assertEqual((p.seg, p.tick, p.constrained, p.residual), (0, 2, False, 199))
        c = self.clock([red(0, 500), red(1300, 300)], tpb=1)
        p = c.quantize(1260)  # nearest tick 3 (1500 ms) lies past the next anchor -> floor tick 2
        self.assertEqual((p.seg, p.tick, p.constrained, p.residual), (0, 2, True, 260))
        self.assertEqual(c.time_of(p), 1260)

    def test_same_bpm_different_phase(self):
        c = self.clock([red(0, 500), red(1130, 500)])
        p = c.quantize(1130 + 250)
        self.assertEqual((p.seg, p.tick, p.residual), (1, 12, 0))
        q = c.quantize(1000)  # still on segment 0's own phase
        self.assertEqual((q.seg, q.tick, q.residual), (0, 48, 0))

    def test_negative_lead_in_and_offset(self):
        c = G.parse_exact(osu_text(4, [red(37, 500)], [tap(4, 0, -463), tap(4, 1, 37)]))
        g = G.encode(c, 24)
        hs = heads(g)
        self.assertEqual(hs[0].tick, -24)
        self.assertEqual(g.head_row[0], 0)
        self.assertEqual(g.head_row[1], 24)

    def test_off_grid_1_16_and_1_32(self):
        beat = 500
        t16 = round(beat / 16)  # 31.25 -> 31
        t32 = round(beat / 32)  # 15.625 -> 16
        c = chart(4, [red(0, beat)], [tap(4, 0, t16), tap(4, 1, t32), tap(4, 2, 1000 + 7)])
        g24, g48 = G.encode(c, 24), G.encode(c, 48)
        r24 = {e.id: e.head.residual for e in g24.events}
        r48 = {e.id: e.head.residual for e in g48.events}
        ids = {e.time: e.id for e in c.events}
        self.assertEqual(r48[ids[t16]], 0)  # 1/16 = 3 ticks at 48
        self.assertNotEqual(r24[ids[t16]], 0)  # 1/16 = 1.5 ticks at 24
        self.assertNotEqual(r48[ids[t32]], 0)  # 1/32 = 1.5 ticks at 48
        self.assertEqual(r24[ids[1007]], 7 - 0)  # authored off-grid by 7 ms: 1000 is a tick
        self.assertEqual(G.multiset(G.decode(g24)), G.multiset(c.events))

    def test_repeating_decimal_beat_length_uses_its_own_anchor(self):
        # 180 BPM written as osu! writes it; ticks are anchor + k * beat / tpb, not a running sum
        c = self.clock([red(0, "333.333333333333")])
        for k in (1, 7, 24 * 400 + 5):
            self.assertEqual(c.canonical_ms(0, k), int(Fraction("333.333333333333") * k / 24 + Fraction(1, 2)))

    def test_unsupported_timing(self):
        for timing, reason in (([], "no_uninherited_timing"), (["0,-500,4,2,0,60,1,0"], "nonpositive_beat_length"),
                               (["0,abc,4,2,0,60,1,0"], "non_numeric_beat_length")):
            with self.subTest(reason=reason):
                c = G.parse_exact(osu_text(4, timing, [tap(4, 0, 0)]))
                self.assertIsNone(c.segments)
                self.assertEqual(c.timing_error["reason"], reason)
                with self.assertRaises(TimingError):
                    G.encode(c, 24)
                # the exact layer still round-trips the chart
                self.assertEqual(G.write_osu(c, c.events), osu_text(4, timing, [tap(4, 0, 0)]))


class DenseView(unittest.TestCase):
    def test_same_tick_collision_goes_to_sidecar(self):
        # two notes 8 ms apart in one lane share a 24-tick row (20.8 ms spacing at 120 BPM)
        c = chart(4, [red(0, 500)], [tap(4, 0, 0), tap(4, 0, 8)])
        g = G.encode(c, 24)
        d = G.build_dense(g)
        self.assertEqual(list(g.sidecar.values()), ["lane_row_collision"])
        self.assertEqual(G.multiset(G.roundtrip_dense(c, g, d)), G.multiset(c.events))
        zero = G.decode(g, use_residual=False)
        self.assertEqual(len({(e.time, e.lane) for e in zero}), 1)  # zero residual merges them

    def test_chord_merge_across_lanes_is_kept_by_residuals(self):
        c = chart(4, [red(0, 500)], [tap(4, 0, 0), tap(4, 1, 6)])
        g = G.encode(c, 24)
        self.assertEqual(g.head_row[0], g.head_row[1])
        self.assertEqual(g.sidecar, {})
        self.assertEqual(G.multiset(G.roundtrip_dense(c, g, G.build_dense(g))), G.multiset(c.events))

    def test_short_ln_collapse(self):
        c = chart(4, [red(0, 500)], [ln(4, 2, 1000, 1004)])
        g = G.encode(c, 24)
        d = G.build_dense(g)
        self.assertEqual(g.sidecar, {0: "short_ln_collapse"})
        self.assertEqual(G.multiset(G.roundtrip_dense(c, g, d)), G.multiset(c.events))

    def test_release_and_reattack_same_lane_same_ms(self):
        c = chart(4, [red(0, 500)], [ln(4, 1, 0, 500), tap(4, 1, 500)])
        g = G.encode(c, 24)
        d = G.build_dense(g)
        self.assertEqual(g.sidecar, {})
        r = g.head_row[1]
        self.assertEqual(d.release[r * 4 + 1], 1)
        self.assertEqual(d.attack[r * 4 + 1], G.TAP)
        self.assertEqual(G.multiset(G.roundtrip_dense(c, g, d)), G.multiset(c.events))

    def test_hold_crossing_tempo_change_and_sustain_mask(self):
        c = chart(7, [red(0, 500), red(1000, 300)], [ln(7, 3, 750, 1300), tap(7, 0, 1300)])
        g = G.encode(c, 24)
        self.assertEqual(g.events[0].release.seg, 1)
        d = G.build_dense(g)
        h, rr = g.head_row[0], g.release_row[0]
        self.assertEqual([d.sustain[r * 7 + 3] for r in (h, rr - 1, rr)], [1, 1, 0])
        self.assertEqual(G.sustain_from_edges(d, (0, d.rows), set()), d.sustain)

    def test_windows_carry_hold_state(self):
        for keys in (4, 7, 10):
            c = G.parse_exact(random_chart(keys, 11, ln_share=0.6))
            g = G.encode(c, 24)
            d = G.build_dense(g)
            whole, _ = G.decode_dense(d, g)
            parts, state = [], {}
            for lo in range(0, d.rows, 24 * 8):
                hi = min(d.rows, lo + 24 * 8)
                sustain = G.sustain_from_edges(d, (lo, hi), set(state))
                self.assertEqual(sustain, d.sustain[lo * keys:hi * keys])
                out, state = G.decode_dense(d, g, row_range=(lo, hi), incoming=state)
                parts.extend(out)
            self.assertEqual(state, {})
            self.assertEqual(sorted(parts, key=str), sorted(whole, key=str))


if __name__ == "__main__":
    unittest.main()
