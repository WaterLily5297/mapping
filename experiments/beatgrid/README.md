# Beat-grid representation experiment (CPU prototype)

A Mania-specific beat-grid representation for 4K-10K with an exact chart layer, an
interchange format with exact residuals and a sidecar, and a dense row x lane model view.
Design, timing equations, state rules and the pilot protocol: [DESIGN.md](DESIGN.md).

Standard library only, Python 3.10+. No GPU, no network, no audio. Nothing here is used by
maniamap's generation, editor or defaults.

| File | Contents |
|---|---|
| `lib/beatclock.py` | red-line segments, ownership, tick quantization, residuals, global rows |
| `lib/gridcodec.py` | `ExactChart` (parse/write), `GridChart` interchange, `DenseChart` view, lane-free inputs |
| `lib/holds.py` | legality, hold state at window boundaries, region edits, fixed-skeleton checks |
| `lib/synth.py` | seeded synthetic fixtures (tests and pipeline runs only) |
| `audit.py` | CPU representation audit (24/zero, 24/exact, 48/zero) |
| `tests/` | unit and regression tests |

## Commands

```bash
python3 -m unittest discover -s experiments/beatgrid/tests -v

# pipeline check on synthetic fixtures (not evidence about Ranked charts)
python3 experiments/beatgrid/audit.py --synthetic 8 --out /tmp/beatgrid-synthetic

# real data (owner's machine): the V33 audit's dev split, or the research held-out rule
python3 experiments/beatgrid/audit.py --charts-jsonl "$W/audit/charts.jsonl" --split dev --out OUT
python3 experiments/beatgrid/audit.py --data-dir RANKED_DIR --heldout --out OUT
```

`audit.py` reads charts and never writes them. It refuses `--split final`. Outputs:
`audit.json`, `charts.jsonl`, `sections.jsonl`, `divergences.jsonl`, `REPORT.md`; exit status
1 when the exact round-trip gate fails. Keep outputs outside the repository.
