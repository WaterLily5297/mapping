# Compare V32 candidate selection

Run these commands from the repository root after the GPU is free. Use Node 20, FFmpeg and FFprobe, and the Mapperatorinator Python environment at the pinned checkout `d31a634`. Set the three paths below for your machine.

```bash
DATA=/absolute/path/to/ranked-song-data
export MAPPERATORINATOR_DIR=/absolute/path/to/Mapperatorinator
export MAPPERATORINATOR_PYTHON=/absolute/path/to/mapperatorinator-venv/bin/python

mkdir -p runs
RUN=$(mktemp -d runs/select-vs-rewrite.XXXXXX)

npx tsx scripts/bench/select-vs-rewrite.ts generate "$DATA" \
  --out "$RUN/candidates" --device cuda --candidates 4 --songs-per-key 20 --seed 1

npx tsx scripts/bench/select-vs-rewrite.ts score "$RUN/candidates" \
  --out "$RUN/results" --device cuda
```

To repeat selection and measurement on the saved candidates, run only the second command with a fresh output directory.

```bash
npx tsx scripts/bench/select-vs-rewrite.ts score "$RUN/candidates" \
  --out "$RUN/results-rerun" --device cuda
```

Each output directory must be new. The generation command saves each attempt as it finishes. A failure stays in the experiment with its seed and elapsed time. Scoring can read a partial cache and counts missing attempts in the per-song results.

## Songs and candidates

Use ranked song folders in the layout produced by `maniamap data-fetch`, with a set ID as the first part of each folder name, a `.osu` chart, and the audio named in the chart's `AudioFilename`. If a folder includes `maniamap-source.json`, the script uses its Ranked entries. For curated folders without that metadata, supply ranked charts.

The script only admits set IDs divisible by 3, the held-out split in [research.md](research.md). It selects at least 20 sets per key count in numeric ID order. Within each set and key count it takes the chart closest to 3.5 Rebirth stars and evaluates a window with the most notes. The default window is 30 seconds, or the full audio length for shorter songs. Generation uses the ranked red timing lines, target difficulty and LN share of the retained interval, and the usual pre-roll and post-roll. The pool uses plain V32 with no reference mapper or LoRA. The seeds start at 1 and increase by 7919 by default.

| Arm | Selection and delivery |
|---|---|
| R | First raw candidate, with no post-processing |
| A | Existing rewrite post-processing and Best of N scoring |
| B | `--select` with rule penalties |
| C | `--select --critic v32` |
| D | `--select --critic v32 --shape-distance` |

A–D reuse the same available candidates in seed order. C and D share one critic batch per song and key count. All metrics use the same half-open evaluation interval and ranked reference. The comparison uses single sections without an explicit star fit or section stitching.

## Time and outputs

Estimate generation time as **time per candidate × N × (4K cases + 7K cases)**. The default run attempts 160 generations. For example, 90 seconds per candidate gives about four hours of generation. Add audio analysis and one teacher-forced critic batch per case during scoring. The example is arithmetic, so time one candidate on your machine for a practical estimate.

- **`candidates/manifest.json`** records the song list, reference and audio paths and hashes, interval, model conditions, N, and seeds.
- **`candidates/candidates/<case>/<number>.osu`** is the saved raw candidate. The adjacent `.json` records its seed, generation seconds, note count in the interval, and any error.
- **`results/cases.jsonl`** contains one row per song and key count. Each arm records its picked seed and raw file, metrics or failure, and the A–D candidate scores in `scoredSeeds` order. The `charts/` path is relative to the results directory. Raw files are relative to the candidate cache.
- **`results/summary.json`** reports means separately for 4K and 7K. Rhythm F1 matches ranked rows within 25 ms and counts failed arms as zero. Other quality means use completed arms and show the completed count. Skill-mix distance is total variation against the ranked skill shares. Fast jacks and hand overload are rates per 1,000 notes. Star error is in Rebirth stars. `notesVsRaw` is the note-count change from R. `notesVsPickedRaw` compares each delivered chart with its own raw input.
- **Timing fields** charge R for one candidate and A–D for their shared pool. `totalGenerationSeconds` counts actual generation attempts once across the whole cache. `totalCriticSeconds` counts the shared C/D critic batches during scoring.

For a CPU smoke run with a synthetic corpus containing one eligible 4K song and one eligible 7K song, use the same commands with `--dummy --songs-per-key 1` added to `generate` and `--device cpu` on both commands. A dummy cache automatically uses the dummy critic on re-scoring. Its summary is marked `"dummy": true`.
