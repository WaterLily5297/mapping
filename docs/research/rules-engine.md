# Quick rules engine: measurements and findings

Measurements behind the rule-based generator (Quick rules) and the analysis it uses, from
November and December 2026. Unless a line says otherwise, every number is on held-out songs
(beatmap set id % 3 == 0; training uses the rest) from project-riz/osu-beatmaps, measured on a
4-core CPU without a GPU. Each script under `scripts/bench/` documents how to reproduce its numbers;
the data itself is not in the repository (see [the research overview](../research.md)).

## Evaluation suite

| Axis | Measure | Script |
|---|---|---|
| Sync with the music | rhythm F1 against the ranked rows (±25 ms) | `generator-bench.ts` |
| Pattern character | skill-mix distance; chord-size distance; repetition | `generator-bench.ts` |
| Difficulty | star error (Star Rating Rebirth) | `generator-bench.ts` |
| Cleanliness / load | dirt: fast jacks, hand overload, one-hand runs | `generator-bench.ts` |
| Song arc (density) | section range, energy follow, build-ups, drops, calm | `expression-bench.ts` |
| Character vs musical state | chords, two-hand rows, movement, turns, symmetry, jacks, LN share per energy group | `character-bench.ts` |
| AI candidates | rhythm / skill / fast jacks per seed, quality-score pick | `seed-rerank.ts` |
| Tempo | exact / octave / 3:2 against the ranked BPM | `audio-bench.ts`, `train-tempo-family.ts` |
| With detected tempo | as the app does | `generator-bench.ts --detect` |
| Songs with tempo changes | full timing | `generator-bench.ts --multi` |

Not covered yet: blind evaluation by players; long-term replay appeal; a combined embedding-distribution distance (planned: optimal transport between measure embeddings of generated and ranked charts).

## Findings

### 1. Audit of the AI path (2026-11-29)
- The V32 mania weights are what the runs load: the 866 MB file was read during the benchmark runs; V32-mini was not used since it was tried on 11-23.
- Star adjustment after the AI (`fitDifficulty`): at 6+ stars it removes 1–7% of the model's notes and adds up to 2%; the raw output is within ±0.16 stars of the target on average (4K +0.14, 6K −0.16, 7K +0.07).
- **Mid 7K (2.3–4.3 stars): the raw AI output was 0.84 stars under the target on every section, and the adjustment added 29% of the notes by rule.** So almost a third of those charts was not the model's. Fix: a 7K difficulty boost on the model input below 5.5 stars (`starBoostAt` in `src/ai/defaults.ts`).
- First try, boost 0.85 (6 songs at 2.3–4.3 stars, the same sections): **it overshot**. Raw bias −0.81 → +0.73 stars (notes 318 → 476 per section); with the extra notes rhythm F1 0.924 → 0.890, skill-mix distance 0.309 → 0.444, dirt 20 → 50. Only one song (Lime – Pixel Planet) got better.
- The response is about 1.8 stars per unit of boost, so it is now 0.4, which should leave no bias. Not verified yet: next AI run.
- A rerun meant for 0.4 reproduced the 0.85 run exactly (`compare-ai.ts` runs the built CLI, which had not been rebuilt). So the AI path is deterministic for a fixed seed.
- **Boost 0.4, verified** (same 6 sections): raw bias −0.81 → **−0.07** (mean error 0.81 → 0.29), notes 318 → 383 per section, so the star fit adds far fewer notes by rule; rhythm F1 0.924 → 0.924, skill-mix distance 0.309 → 0.315, dirt 20 → 32 (0.85 gave 50). Only 6 songs: a larger AI run should confirm it before a release.

### 2. Sections from the audio
`src/automap/sections.ts`: self-similarity of measure vectors, a checkerboard-kernel novelty curve, peaks as boundaries, repeat labels by section similarity. On 50 held-out songs:
- 49% of boundaries are within one measure of a point where the ranked map changes density or pattern (random boundaries: 31%).
- Sections labelled alike are charted alike by ranked mappers: density similarity 0.82 vs 0.54 for different labels.

### 3. The song's arc by density is already followed
`expression-bench.ts`, 7K, 40 songs each:

| | normal: generated / ranked | 5+ stars: generated / ranked |
|---|---|---|
| range between sections | 1.08 / 1.07 | 1.00 / 1.16 |
| density follows energy (r) | 0.86 / 0.85 | 0.89 / 0.87 |
| build-up rise | 2.00 / 1.90 | 2.57 / 2.60 |
| drop density jump | 2.13 / 1.73 | 2.14 / 2.22 |
| calm / loud | 0.23 / 0.23 | 0.22 / 0.18 |

So the missing liveliness is not in how much is played.

### 4. Character is expressed the opposite way (the main finding)
`character-bench.ts`, 7K 5+ stars, 40 held-out songs, per energy group of the music (calm → peak):

| | ranked | generated (Quick rules 1.3.4) |
|---|---|---|
| share of rows that are chords | 0.51 → 0.75 | **0.81 → 0.59** |
| rows with both hands | 0.33 → 0.53 | **0.65 → 0.37** |
| long-note share | 0.14 → 0.05 | **0.23 → 0.29** |
| jacks | 0.16 → 0.13 | 0.24 → 0.04 |
| movement between rows | 0.28 → 0.25 | 0.24 → 0.35 |
| symmetric chord shapes | 0.16 → 0.19 | 0.16 → 0.13 |

Ranked mappers let calm parts breathe (single notes, holds, one hand) and open up at the climax (chords, both hands). The generator did the reverse: chord size came from each sound's strength across the whole song, so the few rows of a calm part, mostly on strong downbeats, became chords, while dense peaks were mostly single notes.

**Hand-set knobs (not shipped).** The chord score scaled by the music's energy (`CHORD_ENERGY`, `generate.ts`) and long-note heads favoured in calm (`LN_CALM`, `longnotes.ts`); both stay off by default (`_setExpression`).
- Grid on 40 training songs (7K 5+ stars), profile gap (mean distance of the ten character features per energy group from the ranked maps): baseline 0.091, chord energy 0.3 **0.083**, 0.45 0.095; every long-note setting made it worse (0.3 + LN 0.4: 0.096, + LN 0.8: 0.101). Long notes in calm already overshoot (generated 0.23–0.38 of calm notes are holds, ranked 0.14), so favouring them there only widens the gap.
- Held-out (40 songs), chord energy 0.3: the inversion is gone (chord rows calm → peak 0.44 → 0.68, ranked 0.51 → 0.75; rows with both hands 0.28 → 0.45, ranked 0.33 → 0.53), profile gap 0.087 → 0.080.
- **But the main suite got worse** (60 held-out songs): rhythm F1 0.817 → 0.795 (40 songs lower, 19 higher), at 6+ stars 0.809 → 0.792 and pattern mix 0.253 → 0.286. Cause: bigger chords in dense parts raise the star rating, so the star search lowers density, and the rows it drops are rows the ranked maps play.
- Calm-only variant (energy only shrinks chords in calm, never grows them in loud parts), 0.6: rhythm −0.006, pattern mix 0.276 → 0.265 overall but 0.253 → 0.269 at 6+ stars with more dirt; calm parts now have too few chords (0.36 vs 0.51).

**Learned from ranked maps (not shipped).** `scripts/bench/chord-targets-energy.ts` measures the ranked chord-size distribution per star range **and energy group** (298 training songs, 7K): at 5 stars single notes are 57% of calm rows and 36% of peak rows, and every star range shows the same rise. With `_setChordByEnergy(true)` each row is sized from its group's distribution, ranked only against rows of the same group (`CHORD_TARGETS_BY_ENERGY`).
- Character, 40 held-out songs: **profile gap 0.087 → 0.073**, the closest of all variants; density per group now matches the ranked maps (rows per 1/4 beat 0.52 / 0.75 / 0.88 / 0.97 vs 0.54 / 0.76 / 0.88 / 0.94); chords rise from calm to peak (0.59 → 0.65) but less than ranked (0.51 → 0.75).
- Main suite, 60 held-out songs, against the same code without it: rhythm F1 0.817 → 0.803 (39 songs worse, 17 better), 6+ stars 0.808 → 0.795; pattern mix 0.276 → 0.284 and 0.252 → 0.267; dirt lower (73 → 70).
- Sizing chords by energy only after the star search, so the search keeps its density: worse again (rhythm F1 lower on 48 of 60 songs, star error 0.029 → 0.044) and the star fit flattens the chords (0.60 in every group).

**What this says.** At the same star rating the generator cannot afford the ranked maps' chords where the music peaks without dropping rows. The character table points at why: in every energy group the generator moves across lanes more than ranked maps (0.33 vs 0.25 of the lane range between rows) and repeats a column far less (jacks 0.05–0.08 vs 0.13–0.20). A first guess was that its patterns are harder per note.

**Rejected: column choice is not harder per note.** `scripts/bench/recolumn-bench.ts` keeps a ranked chart's rows (times and chord sizes) and lets the pattern engine choose the columns again (59 held-out 7K charts, 5+ stars, stars 7.79): the engine's columns give 7.77 stars (−0.02), with more movement (0.30 vs 0.26) and fewer jacks (0.10 vs 0.14). Allowing 1/4-beat jacks gives +0.25, chordjack placement +1.22, random columns +1.07. The ranked maps' extra jacks do not make them cheaper either.

**Found: the rhythm is too uniform.** `scripts/bench/chord-gap-bench.ts` (40 held-out 7K songs, 5+ stars), rows by the gap to their nearest row:

| gap | ranked rows | generated rows | chord share ranked / generated |
|---|---|---|---|
| ≤ 1/6 beat (bursts) | 15.9% | 8.8% | 0.37 / 0.41 |
| 1/4 | 63.9% | 78.5% | 0.69 / 0.59 |
| 1/3 (triplets) | 1.4% | 0.0% | 0.66 / 0.40 |
| 1/2 | 16.5% | 10.5% | 0.76 / 0.88 |
| ≥ 1 | 2.3% | 2.1% | 0.63 / 0.98 (3.7 notes per row; energy groups: 0.74 / 2.5) |

The rhythm model scores every tick alone and the generator keeps the best N, so strong 1/4 onsets win everywhere: fast bursts at half the ranked share, no triplets, too few 1/2 passages. With chords on top of a near-continuous 1/4 run, every chord lands in a dense passage, which is what the star rating weighs most. **Rejected: forcing the ranked rhythm mix.** `scripts/bench/grid-targets.ts` → `gridtargets.ts` measures the ranked share of rows on the 1/2 grid, the 1/4 grid only and finer grids per star range (7K 6+ stars: 61% / 31% / 9%); with `_setGridTargets(true)` the best-scoring ticks of each class are kept in those proportions. On held-out songs the mix then matches (rows on the 1/2 / 1/4 / finer grid 0.579 / 0.334 / 0.086, ranked 0.573 / 0.334 / 0.092; before 0.557 / 0.405 / 0.038; 1/2 passages 16.0% vs 16.5%) and dirt drops (73 → 63, 6+ stars 100 → 82), **but rhythm F1 falls 0.817 → 0.744 (51 of 60 songs worse; 6+ stars 0.808 → 0.707)**. The right amount of bursts in the wrong places: about 7% of rows moved from 1/4 to finer ticks and nearly all of them missed.

**Why: the audio features do not see bursts.** `scripts/bench/rhythm-class-auc.ts` (30 held-out 7K songs, 5+ stars), AUC for "a ranked row is on this tick", within each grid class:

| class | ticks with a ranked row | rhythm model | detected onset strength |
|---|---|---|---|
| 1/2 grid | 87.6% | 0.885 | 0.730 |
| 1/4 grid only | 48.3% | 0.757 | 0.551 |
| finer | 6.2% | 0.661 | **0.510** (chance) |

The onset feature takes the strongest onset within ±35 ms of the tick, but 1/6 and 1/8 ticks are 7–20 ms apart, so one burst note lights up its neighbours too. (A first AUC run without averaged ranks for ties showed the onset feature inverted, 0.15; that was an artefact of the many ticks with no onset, a tied 0.) Two features on the finest grid's scale (nearest onset in half fine-grid steps, strongest onset within half a step; `onsetAlign`, `osTight` in `rhythm.ts`) did **not** help: retrained on the same ticks (~860 songs) with and without them, held-out precision at the ranked note count is 0.851 / 0.852 vs 0.851 / 0.851 (MLP, MLP per key) and 0.844 vs 0.843 (linear). The shipped model, trained on more songs (0.855), stays; it ignores the extra features. Telling bursts apart needs a better audio front end (percussive separation, finer transient detection), not a rescaled window.

**Percussive separation finds some of it.** `scripts/bench/percussive-auc.ts`: HPSS (median filters along time and frequency, soft masks) on a 5 ms STFT, onsets from the percussive part's spectral flux. AUC of the strongest onset within half a fine-grid step (15 held-out 7K songs, 5+ stars): 1/2 grid 0.704 → **0.775**, 1/4 only 0.551 → 0.566, finer 0.510 → **0.612**. The first audio signal with information about bursts.

**But the rhythm model does not turn it into better placement (rejected).** Percussive onsets as two more rhythm features (`percAlign`, `percTight`; `src/automap/percussive.ts`, about 12 s per song), retrained on the same 352 songs with ablations: held-out precision 0.851 (no new features) / 0.852 (alignment) / 0.853 (alignment + percussive), within noise. Within each grid class the new model ranks ticks *worse* (AUC 1/2 0.885 → 0.882, 1/4 only 0.757 → 0.739, finer 0.661 → 0.578): trained on all ticks at once, the grid class dominates the loss and the fine-tick signal is not used. In the generator (60 held-out songs, 7K): rhythm F1 0.817 → 0.808 (40 songs worse); with the ranked grid-class mix 0.750 (vs 0.744 with the old model). The shipped model stays; percussive onsets are only computed by the benchmarks (`--percussive`).

**What this says about the rule-based path.** Quick rules picks rows tick by tick and keeps the best N; where a ranked mapper writes a burst or thins out to 1/2 is a decision about the phrase, not about one tick. The AI engine (the default when installed) models the sequence and scores 0.92 rhythm F1 on its sections. For rhythm structure, the next step looked like a phrase-level choice.

**Rejected: a rhythm prior from similar-sounding ranked measures.** `rhythmPrior` (`retrieval.ts`): for each measure the 8 nearest ranked training measures by sound; each tick's log-odds gets β × (share of those neighbours with a row there − the measure's mean) (`_setRhythmPrior`, `generator-bench --rhythm-prior`). Tuned on 30 held-out 7K songs from the other end of the list (`--reverse`, disjoint from the 60-song benchmark): rhythm F1 0.812 → 0.813 (β 1), 0.812 (β 2), 0.809 (β 4); pattern mix 0.240 → 0.241 / 0.253 / 0.254. Other songs' timing does not predict this song's ranked rhythm better than the model does.

**Where this leaves rhythm.** Four ways to change which rows Quick rules plays (grid-class quotas, rescaled onset windows, percussive features, an example prior) all failed the rhythm match. The per-tick rhythm model (0.855 held-out precision, 0.817 rhythm F1 in the generator) looks saturated on these audio features. The AI engine, which models the sequence, is the path for rhythm structure; Quick rules keeps its rhythm.

### 5. Map by example (vector search)
`src/automap/retrieval.ts`: each measure as a 66-dimensional sound vector (onset strength and low/mid/high energy on a 1/4-beat grid, loudness, brightness, all relative to the song); 71,683 measures from 298 training songs (7K).
- Copying the nearest ranked measures: pattern mix much closer to ranked maps (7K ~6★ skill distance 0.276 → 0.232), but rhythm F1 0.817 → 0.734: the copied timing belongs to another song.
- Stretch matching (neighbouring measures) and blending (rows supported by other top matches) help slightly at 6+ stars.
- **Hybrid** (Quick rules decides when, the examples decide which columns): pattern mix 0.276 → 0.259 (40 songs better, 18 worse), 6+ stars 0.253 → 0.241, rhythm −0.005, dirt up to the ranked maps' level. Not shipped yet.

### 6. Tempo
- With the detected tempo instead of the ranked one, rhythm F1 drops by about 0.01; an octave error costs nothing, a 3:2 or wrong tempo costs a lot but is rare.
- Picking the octave family first (shipped in 1.3.3): errors other than an octave 11 → 6 of 617 held-out songs.

### 7. Key counts 1K–18K
**File format and clients.** The key count is the `CircleSize` of the `[Difficulty]` section, the total number of columns (1–18). osu!lazer draws at most 10 columns per stage (`ManiaRuleset.MAX_STAGE_KEYS`) and splits a chart of more columns into two equal stages (`ManiaBeatmapConverter`: `TargetColumns /= 2`, `Dual`), so 12/14/16/18K are two 6/7/8/9-column stages, and an odd count above 10 cannot be shown as written. In osu!stable, Co-op doubles 5–9K into 10–18K; the Co-op mod is unranked. lazer's editor check refuses charts under 4K for ranking. `SpecialStyle: 1` is the N+1 layout (a scratch column on the left), not co-op.

**What exists to learn from** (`scripts/bench/keycount-survey.ts`; ranked, approved and loved maps in project-riz/osu-beatmaps; all 74 shards, 27,180 mania charts):

| keys | charts | share | songs | median stars | 6+ stars |
|---|---|---|---|---|---|
| 1K | 22 | 0.08% | 4 | 3.80 | 1 |
| 2K | 5 | 0.02% | 2 | 3.48 | 0 |
| 4K | 19,408 | 71.4% | 6,173 | 3.12 | 854 |
| 5K | 679 | 2.5% | 220 | 2.57 | 15 |
| 6K | 920 | 3.4% | 286 | 3.28 | 92 |
| 7K | 5,016 | 18.5% | 1,579 | 3.75 | 1,066 |
| 8K | 289 | 1.1% | 94 | 2.80 | 14 |
| 9K | 202 | 0.7% | 61 | 2.06 | 8 |
| 10K | 502 | 1.8% | 106 | 2.83 | 31 |
| 12K | 48 | 0.18% | 13 | 1.95 | 0 |
| 14K | 9 | 0.03% | 4 | 1.35 | 0 |
| 16K | 48 | 0.18% | 11 | 1.87 | 0 |
| 18K | 32 | 0.12% | 10 | 1.39 | 0 |

None at 3K, 11K, 13K, 15K or 17K. 4K and 7K can be learned per key count; 5/6/8/9/10K have hundreds of charts, mostly under 3 stars; 1–2K and 12K+ have a handful of songs. Anything claimed for those is a rule or a transfer, not a learned result.

**Ranked charts play the same rhythm at every key count** (per-chart statistics of the rare counts, rice charts, median per star range):

| keys | 1.5–2.5 stars: rows/s, notes/row | 2.5–3.5 | 3.5–4.5 |
|---|---|---|---|
| 5K | 3.85, 1.32 | 5.50, 1.50 | 6.67, 1.60 |
| 6K | 4.05, 1.34 | 5.39, 1.58 | 6.49, 1.66 |
| 8K | 3.94, 1.34 | 5.22, 1.60 | 6.44, 1.74 |
| 9K | 4.09, 1.42 | 5.20, 1.70 | 6.35, 1.89 |
| 10K | 3.96, 1.32 | 5.37, 1.48 | 6.53, 1.66 |
| 12K | 4.30, 1.36 | 5.29, 1.60 | 6.09, 1.71 |
| 16K | 4.15, 1.56 | 4.87, 1.68 | (3 charts) |

At the same star rating, more keys change the layout, not how much of the music is played; chords grow a little (1.6 → 1.9 notes per row). Local 4K / 6K / 7K ranked maps at 3.5–4.5 stars: 6.7 / 6.0 / 6.1 rows/s.

**The generator on every count** (Quick rules, one song, 4 stars): every count from 1K to 18K gives a valid chart on target (3.96–4.03 stars) with no overlaps. Two findings:
- 2K had 37 jacks under 120 ms, all next to a chord: in a 1/4 run two columns cannot hold a chord and its neighbour. Fix (on by default): rows closer than the jack limit may not use more notes together than there are columns; the biggest chord in the window shrinks (`FIT_CHORDS_TO_KEYS`, `generate.ts`). 2K: fast jacks 37 → 6 (the rest under long notes), rows 1,761 → 2,142 at the same stars; on a fast synthetic song 80 → 0 (`test/styles.test.ts`); 3K–18K unchanged. 7K held-out (60 songs, all and 6+ stars): no measurable change (rhythm F1 0.817 → 0.817 and 0.809 → 0.808, at most 10 songs differ on any measure).
- At equal stars the generator played fewer rows the more keys there were, the opposite of ranked charts: at 4 stars 4K 6.2 rows/s with 1.5 notes per row, 7K 5.2 / 1.9, 10K 3.4 / 2.5, 18K 1.6 / 4.0. The chord-size limit grew with the key count. Fix (on by default, `WIDE_CHORDS_FROM_7K`): 8K and up size chords through the ranked 7K distribution, the nearest key count with data. Now 8K 5.2 / 1.9, 10K 4.9 / 1.9, 12K 4.7 / 1.9, 18K 4.3 / 1.9: like the generator's 7K (which, like it, stays below ranked 7K's 6.1 rows/s); 10K and 18K still reach 6.5 stars cleanly. Verified against the ranked statistics above, not on held-out 8K+ songs (none collected locally). The same transfer for 6K (held-out, 26 songs) did not help: rhythm F1 0.779 → 0.774, pattern mix 0.330 → 0.344, only dirt lower (56 → 50), so it starts at 8K (`_setChordsFrom7KAt`).

### 8. Shapes: how the notes move, not only how many
**The old analysis named most of a 7K chart by chord density.** In 120 ranked 7K training charts the pattern classifier (`patterns.ts`) put 52% of the time under "light / dense chordstream" and found almost no jumptrills (0.3%), split trills (0.0%), brackets (1.9%) or chord rolls (0%): it does not look at how chords are laid out. A pattern mix built on it would have been a chord-amount setting.

**Shape analysis** (`src/analysis/shapes.ts`): each row against its neighbours, whatever its size. Two disjoint column groups taking turns (chord sizes may vary) are named by geometry: nested = split trill, interleaved = bracket, otherwise jumptrill, single notes = trill; one side always the same single column = anchor. Also rolls, chord stairs (equal blocks moving one way), jacks / chordjacks, slow rows; and dimensions: lane movement, direction changes, both-hand rows, hand alternation, adjacent and symmetric chords, jacks, column balance, repeated shapes, grace notes, snaps.

**Validated on the generator's own figures** (`scripts/bench/shape-bench.ts validate`, 7K, figures lasting 4+ rows): this exposed that **the generator's figures were not figures**. Each row took the chord size the rhythm stage planned and only borrowed the figure's columns ("bracket" came out as O...O.O / .....O. / O...... / ...O...), so nothing read as a jumptrill or bracket, to the analysis or to a player. With coherent figures (a trill side played whole, stairs moving by their own width and at least 3 positions, brackets as interleaved pairs, jumptrills one hand-block against the other, anchors kept clear): recognised as intended jumptrill 0.05 → **0.76**, split trill 0.00 → **0.79**, bracket 0.01 → **0.79**, trill 0.43 → 0.59, roll 0.38 → 0.54, chordjack 0.93; anchor 0.32 and chord stair 0.28 stay weak (the jack limit breaks them mid-figure).

**Coherent figures are not the default.** Held-out generator suite (60 songs): 7K chord-size distance 0.161 → 0.195, dirt 73 → 98 (52 songs worse), rhythm −0.006; 6+ stars dirt 100 → 150; 4K about the same. The figures' own chord sizes drift from the ranked distribution and some are hard on the hands. They are used when the player sets a pattern mix (an explicit request for figures).

**Ranked vs generated (7K, 40 held-out songs, shares of rows):**

| | ranked | generated |
|---|---|---|
| loose stream / chordstream | 0.17 / 0.17 | 0.26 / 0.31 |
| jumptrill | 0.15 | 0.08 |
| roll | 0.045 | 0.002 |
| chordjack | 0.17 | 0.08 |
| anchor | 0.15 | 0.14 |
| lane movement | 0.26 | 0.35 |
| hand alternation | 0.64 | 0.79 |
| symmetric chords | 0.20 | 0.13 |

The generator's patterns are looser and more restless than a ranked mapper's. Ranked defaults per key count and star range (`scripts/bench/shape-bench.ts defaults` → `shapedefaults.ts`): 7K 5–7★ stream 0.20, chordstream 0.19, jumptrill 0.12, anchor 0.14, chordjack 0.18, chord stair 0.07; 4K 5–7★ anchor 0.25, chordjack 0.28, stream 0.24.

**Pattern mix** (Generate → Pattern mix, `--mix`): the target is a share per shape; the engine's family weights follow it, the chart is measured and the weights corrected (`calibrateShapeMix`, up to 3 rounds; best-of-N also weighs the distance to the mix). One held-out song: ranked 7K mix at 5★ reached within 0.09 (total variation), a jumptrill-heavy mix (40%) within 0.09 (jumptrill 6% → 35%); at 3.5★ 0.11 and 0.20 (sparse rhythms leave little room for fast figures, and a column repeated at 1/2 beat counts as a jack, in ranked charts too). The AI engine has no shape controls: a mix becomes its closest style tags.

**The ranked mix as a default target: not adopted.** `generator-bench --ranked-mix` (40 held-out songs; shapeTV = shape distance to that song's own ranked chart):

| | 7K | 4K |
|---|---|---|
| shape distance | 0.308 → **0.258** (33 better, 7 worse) | 0.314 → 0.352 (19 / 21) |
| rhythm F1 | 0.809 → 0.794 | 0.775 → 0.786 |
| chord-size distance | 0.153 → 0.183 | 0.210 → 0.216 |
| star error | 0.027 → 0.039 | 0.024 → 0.051 |
| dirt | **71 → 106** (38 worse) | 141 → 112 |

In 7K the shapes come much closer to the song's ranked chart, but the charts get dirtier; in 4K the shapes do not come closer at all.

**Where the dirt came from.** Split into its parts (8 held-out 7K songs, per 1000 notes; ranked / generated / generated with the ranked mix): fast jacks 13 / 33 / 7, jacks within half a beat 233 / 162 / 213 (anchors and chordjacks, as asked), **hand overload 4.4 / 6.5 / 19.4**, one-hand runs 48 / 22 / 21. Overloaded rows by the family behind them: jumptrill 24% of its rows, every other family 3% or less: a 3-note block under one hand alternating fast. Capped at 2 notes per hand: overload 4.3, dirt score 79 (ranked 101, generated 102). Rerun with the cap (40 songs, 7K): shape distance 0.308 → 0.252 (29 / 11), pattern mix 0.280 → 0.262, dirt 71 → 83 (ranked charts on the same songs: 102), rhythm F1 0.809 → 0.797, star error 0.027 → 0.045. 4K unchanged (its jumptrills are fixed pairs).

**Why a fixed mix fits 4K badly:** 4K songs differ more from one another than from the average. One held-out song's ranked 4K chart is 75% chordjack (dense 4K chord streams cannot avoid sharing columns), the 4K average 30%; forcing the average moves such a song away from its own chart. The mix stays opt-in.

**Can a song's shapes be predicted? Not from what we have (rejected twice).**
- *From the sound:* a shape model (`scripts/bench/train-shape-model.ts`: softmax regression from the style features of each measure, plus key count, to the measure's shape shares; 350 training songs, 64,000 measures; Adam): held-out cross-entropy 1.79 vs 1.81 for the key/star average of the training measures, about 1% better per measure; per song no closer to the ranked chart's own mix than the fixed default (7K 0.243 vs 0.224, 4K 0.262 vs 0.259, 6K 0.342 vs 0.264). Not shipped; `autoShapes` and its app option stay hidden without a trained model (`shapemodel.ts`).
- *From the mapper:* the same mapper's charts of other songs, as the target (leave the song out): 4K 0.270 vs 0.272 for the key/star average (1,088 charts), 7K 0.273 vs 0.250 (483); a random other mapper 0.337 / 0.318. Mapper style exists (better than another mapper) but predicts less than the average.
- So a chart's shape mix varies in ways neither these audio features nor the mapper explain. The per-key-count, per-star default is close to the best fixed target; choosing differently per song is the player's call, which the mix panel gives them.

**The AI engine's shapes** (`scripts/bench/ai-shapes.ts`: AI sections of earlier `compare-ai` runs, default settings, against the same windows of the ranked charts; raw AI output, before the star fit):

| 7K | 6.9–10.3★: ranked | AI (6 songs × 4 seeds) | 2.3–4.3★: ranked | AI (6 × 3) |
|---|---|---|---|---|
| jumptrill | 0.23 | 0.27 | 0.14 | 0.09 |
| anchor | 0.18 | 0.15 | 0.11 | 0.13 |
| loose stream / chordstream | 0.13 / 0.27 | 0.06 / 0.16 | 0.31 / 0.18 | 0.27 / 0.32 |
| chordjack | 0.06 | **0.20** | 0.14 | 0.07 |
| lane movement | 0.26 | 0.25 | 0.33 | 0.29 |
| jacks | 0.05 | **0.16** | 0.11 | 0.05 |
| notes per row | 2.46 | 2.83 | 1.87 | 1.72 |

At high stars the AI writes ranked-like figures and moves like a ranked mapper (Quick rules: jumptrill 0.08, movement 0.35), but jacks three times as often with heavier chords; at low stars it under-shoots (raw output below the target before the boost). Six songs per slice: a lead, not a basis for a change yet. The extra jacks are chordjacks of 3+ notes: at 1/3–1/2 beat 9.3% of rows (ranked 2.7%), at 1/4 or faster 2.9% (ranked 0.3%); jacks in rows of 1–2 notes are rare in both (0.7–1.1% vs 0.5%). A lean towards chordjack, not broken streams; the 7K clean-up (`breakFastJacks`, rows of up to 2 notes) rightly leaves them.

**Restless streams: fixed for 7K.** The generator moved 0.35 of the lane range between rows (ranked 0.26) and switched hands on 78% of one-hand rows (ranked 60%). A movement cost in the column scorer did nothing (0.349 → 0.345): stream and jumpstream rows take their columns straight from the family's own order, "least recently used, other hand first". That order now also weighs lane distance from the previous row (`local`, ms of recency per lane), keeps the other-hand push (`hand`), switches hands after 2 one-hand rows (`run`) and takes at most 2 notes per hand. Sweeps on 15 held-out 7K songs (shape-bench); locality alone over-corrected (40/60: hand alternation 0.47, one-hand runs 55 per 1000 notes vs ranked 43, hand overload 8.1 vs 5.1); with the run limit and the 2-per-hand cap (100/60/2): hand alternation 0.593 (ranked 0.595), one-hand runs 45 (43), overload 1.9 (5.1), movement 0.29 (0.27), loose stream 0.185 (0.19). Held-out generator suite, 60 songs: 7K shape distance 0.308 → 0.270 (30 closer, 10 further), star error 0.029 → 0.025, rhythm 0.817 → 0.815, pattern mix 0.276 → 0.274, dirt 73 → 78 (ranked 106); 6+ stars star error 0.053 → 0.045, pattern mix 0.252 → 0.261, dirt 100 → 109 (ranked 151). The default for 7K (`STREAM_PREFERENCE`); 4K (60/40: no shape gain) and 6K (rhythm −0.008, pattern mix and stars worse) keep the old rule, and so does stereo sound direction: there the run limit and locality pulled against the sound's side (test split of left/right lanes 1.75 → 1.47; with the old rule in stereo mode 1.75 again). Anchors (0.22 vs 0.16) and chord stairs (0.13 vs 0.06) still overshoot; settings that trim them (100/45/2, 120/45/2, 100/60/3) pay in hand alternation or turns (gap to ranked in movement, turns and hand alternation 0.06 for 100/60/2 vs 0.10–0.16), so 100/60/2 stays.

### 9. Key layouts
`layout` (Generate → Advanced, `--layout`): odd key counts let the middle column count as the left or right hand when hands are balanced and chords split (7K at 4.5★: notes per hand with the middle column 1,187 / 971 for left, 945 / 1,235 for right; the effect is modest). 8K N+1: a 7K chart in columns 2–8 and a scratch lane with sparse notes on the strongest low-band hits, at least a beat apart, `SpecialStyle: 1` (one song: 142 scratch notes, 6%; stars on target after one correction for what the lane adds). Even key counts from 8K: co-op, one half-width chart per player at the target stars (12K at 4.5★: players 4.55 / 4.52; the whole chart rates 8.82, so the result shows each player's stars).

### Per-key-count data: 5K and 8K-18K (November 2026)

The learned tables came from 4K, 6K and 7K charts only; other key counts borrowed (8K and up: 7K's chord sizes; others: the nearest shape mix). A scan of 67 of the 74 shards of the project-riz dataset for ranked, approved and loved charts of 1-3K, 5K and 8K-18K (`maniamap data-fetch --keys ... --status 1,2,4`, 1,470 charts from 402 songs) gave, as rice charts with one red line: 5K 248, 8K 196, 9K 96, 10K 191, 12K 22, 16K 26, 18K 8, 14K 5, 1-2K 3 (`scripts/bench/keycount-data.ts`). Wide key counts are mostly loved charts with several red lines.

- **Shape mix** (the pattern-mix panel's "ranked charts use this" starting point, a measurement): own ranked mixes for 5K, 8K, 9K, 10K and 12K from the training songs (set id % 3 != 0), merged with the 4K/6K/7K ones (`shape-bench.ts defaults --merge`). Of two equally near key counts the panel now borrows from the one with data at the chosen stars.
- **Chord sizes** (auto style; a generation choice, so held-out songs decide). Own tables from training songs, at least 8 charts per star range (`chord-targets.ts --keys 5,8,9,10 --min 8`), against the current behaviour (8K+ borrow 7K's table, which starts at 4 stars; 5K had none), on held-out songs (`generator-bench --heldout-id --style auto --own-chords K`):

| keys (songs) | chord-size TV | skill-mix TV | rhythm F1 | star error | dirt (ranked) |
|---|---|---|---|---|---|
| 5K (26) | 0.197 -> **0.124** | 0.377 -> **0.363** | 0.805 -> 0.794 | 0.031 -> **0.026** | 45.7 -> 46.7 (45.2) |
| 8K (23) | 0.185 -> **0.152** | 0.327 -> 0.331 | 0.775 -> 0.761 | 0.031 -> **0.025** | 36.7 -> 45.2 (63.4) |
| 9K (10) | 0.229 -> **0.154** | 0.320 -> 0.370 | 0.771 -> 0.735 | 0.021 -> 0.036 | 40.4 -> 51.9 (61.3) |
| 10K (18) | 0.204 -> **0.147** | 0.275 -> **0.265** | 0.782 -> 0.759 | 0.029 -> 0.033 | 54.7 -> 64.9 (63.7) |

  Own tables always bring the chord sizes closer, but from 8K up they cost rhythm F1 and add dirt: with smaller chords at low stars the star search adds rows that the ranked charts do not have. 5K is better overall and now uses its own table (`CHORD_OWN_KEYS = [5]`); 8K-10K keep 7K's. The samples are small (10-26 songs).
- **Speed-first** (the star search trying rows before chords, `--speed-first 0`) did not change it: chordstream stayed at 80-88% and the other measures moved within noise, so it stays off. The likely cause is earlier: the rhythm model (trained on 4K/7K) picks fewer fast rows at wide key counts.
- **Open:** at 5K-10K the generator writes chordstream for 76-86% of the time against 53-64% in ranked charts, and far less plain stream (2-10% against 8-16%), with or without the own tables. That is the next gap for wide key counts (stream rows sized as chords).

### Recurring phrases: do mappers chart audio repeats alike? (December 2026)

Repeats of 4+ bars were found from the audio alone (`src/automap/phrases.ts`: per-bar rhythm, chroma and timbre on the ranked chart's own bars), and each aligned bar pair was compared in the ranked chart: rhythm overlap is the Jaccard of the note positions in the bar (1/12 beat); pattern overlap counts positions and columns, mirrored or not (`scripts/bench/phrase-bench.ts`). The baseline is random bar pairs outside any repeat, as far apart.

- **Agreement rises with audio similarity** (120 training songs, 4K/7K): bar pairs under 0.70 had no more chart rhythm in common than random pairs (0.51 vs 0.52), 0.80-0.85 had 0.81, and 0.90+ about 0.96. The first threshold (Otsu split, floor 0.6) let in mostly weak pairs (0.55 vs 0.52); a floor of 0.78 gives 0.81 vs 0.60.
- **Held out** (120 other songs): 102 songs have repeats, 19% of their mapped bars; repeats share 0.84 of their chart rhythm (random pairs 0.58), and repeats marked *same* 0.90 (pattern overlap 0.52 vs 0.26). Mappers chart what the analysis calls a repeat nearly the same: copying the first passage is a sound starting point, and the bars the analysis marks as changed (0.79 rhythm overlap) are where the mapper's own decision matters.
- **Next:** adaptation beyond skipping changed bars (extra percussion, a longer ending), cue persistence in the project, and using approved repeats as a constraint in generation.

## Drum hits against annotated data (MDB Drums)

How well do the attack detector (`attacks.ts`) and the kick/snare/hat/tom rules (`drumHit` in `musicmap.ts`) agree with human-annotated drums, and does a small learned classifier do better? `npx tsx scripts/bench/drum-bench.ts "<MDB Drums>/" --cache hits.json` measures it, `scripts/bench/train-drum-class.ts hits.json [--write]` fits and cross-validates the classifier.

**Data.** [MDB Drums](https://github.com/CarlSouthall/MDBDrums) (Southall et al., ISMIR 2017): 23 MedleyDB tracks (all "Music Delta" stems, rock, jazz, country, reggae, metal...), with a drum-only mix and the full mix per track and 7994 annotated onsets in 6 classes: KD 1539, SD 2654, HH 2639, CY 1002, TT 90, OT 70. Licence CC BY-NC-SA 4.0: research use only; the audio and annotations are never committed, the bench reads a local clone. Audio is decoded to 22.05 kHz stereo (as the app does) and analysed with the app's settings (`detect: 'both'`, `timeFrom: 'band'`, `timePoint: 'slope'`).

**Scoring.** A detected attack matches an annotation within 30 ms, one to one (closest pairs first). Onset P/R/F1 count every detection and annotation; timing error is detected minus annotated. Classes are scored on matched hits: KD, SD, HH, TT as kick, snare, hat, tom; cymbals (CY) count as "hat" (the app has no cymbal kind); OT is shown in the confusion but not scored. On the full mix every attack is classified, without the "is it a drum" gate of `partsFromMix`.

**Split.** Leave-one-track-out: each track is classified by a model fitted on the other 22 (both its versions held out together). Artists cannot be kept apart: all 23 tracks are from the same label. The L2 strength (0.01) was fixed before the runs; a `--balance` variant (class-weighted) was tried and was worse on the mix (46.6 % accuracy), so the default is unweighted.

#### Onsets (same for rules and learned)

| audio | precision | recall | F1 | median abs error | p90 abs error | median signed error |
|---|---|---|---|---|---|---|
| drum-only | 87.8 % | 76.8 % | 81.9 % | 5.0 ms | 12.4 ms | -4.5 ms |
| full mix | 60.3 % | 71.3 % | 65.3 % | 5.2 ms | 19.6 ms | -3.4 ms |

Per track, drum-only F1 runs from 69 % (Grunge) to 88 % (Disco), mix F1 from 45 % (Country1) to 82 % (SpeedMetal). Detections come about 4 ms before the annotation. In the mix the precision drops because other instruments' attacks count as false positives.

#### Classes (held-out tracks), 4 kinds, over matched KD/SD/HH/CY/TT hits

| audio | classifier | accuracy | macro-F1 kick/snare/hat | F1 kick | snare | hat | tom |
|---|---|---|---|---|---|---|---|
| drum-only | rules | 24.4 % | 17.2 % | 0.0 | 40.8 | 10.9 | 4.6 |
| drum-only | learned | **76.1 %** | **76.6 %** | 77.4 | 80.9 | 71.5 | 0.0 |
| full mix | rules | 11.4 % | 10.1 % | 0.5 | 29.7 | 0.1 | 2.5 |
| full mix | learned | **61.6 %** | **61.2 %** | 56.7 | 61.5 | 65.5 | 0.0 |

Confusion, drum-only (rows: annotated, columns: predicted), rules then learned:

| | kick | snare | hat | tom | | kick | snare | hat | tom |
|---|---|---|---|---|---|---|---|---|---|
| KD | 0 | 702 | 0 | 454 | | 1085 | 25 | 45 | 1 |
| SD | 0 | 1290 | 0 | 921 | | 82 | 1944 | 176 | 9 |
| HH | 0 | 1663 | 49 | 222 | | 314 | 475 | 1145 | 0 |
| CY | 0 | 434 | 102 | 162 | | 161 | 89 | 445 | 3 |
| TT | 0 | 29 | 0 | 43 | | 7 | 63 | 2 | 0 |

The rules were written for separated stems and do not transfer: in the hits inspected, a kick's spectral centroid after the attack is about 2-4 kHz (the beater click), not under 600 Hz, so a kick is never called a kick (it becomes a tom when its low thump reads as pitched, f0 about 55 Hz, otherwise a snare), and most hats fall through to "snare" because their treble is not 12 dB above the body. The learned classifier (`src/automap/drumclass.ts`, softmax regression on 24 features of `Attack` and `Timbre`: band levels relative to the loudest band, band rises, centroids, flatness, rise and sustain times, hardness, attack time, tilt, harmonicity, decay) separates kick from the rest well and confuses hat with snare and cymbals with hats. Toms (90 annotations) are too few to learn and are never predicted: `drumHit` should keep its tom rule or toms be dropped. Weights are in `src/automap/drum-model.json` (fitted on all 23 tracks); `classifyDrum(a, t)` is not wired into `musicmap.ts`.

Limits: 23 tracks of one label and one drum-recording style, so the absolute numbers are optimistic for other music; no rule thresholds were re-tuned, so "rules" means the shipped rules only; the full-mix numbers skip the drum gate; onset recall is capped by what `detectAttacks` finds (23 % of annotated hits are missed even in the drum-only audio).

## Experiments that did not help
- Retraining small linear models (rhythm, style, energy, tempo) on 3× the data: ±0.003.
- Larger rhythm hidden layer (64 units, 6 passes): 0.862, same as 32 units.
- 7K LoRA on twice the hard 7K maps: worse than plain V32 on every measure (fast jacks 50 vs 18).
- Fewer shape repeats (repeat scale 0.3): matched the ranked repetition rate but worsened 7K pattern mix on most songs.
- 4K speed-mode chords and earlier minijacks; 6K long notes at 0.1 or 0.15 without longer holds: training-only gains.
- Per-key style models for 6K/7K: no better than the shared one.

## Open problems
- Jacks and movement: ranked 7K maps keep 13–20% jack rows at every energy level and move about 0.25 of the lane range between rows; the generator 5–8% and 0.33. Not what costs stars (finding 4), but still a difference in feel.
- Expressing the arc through chords costs rhythm F1 as long as patterns stay this costly per note (finding 4).
- Symmetry and the deliberate breaking of repetition are not modelled yet.
- Emotion space beyond energy: valence (mode, harmony), tension (dissonance, rising density), complexity, surprise; needs chroma and harmonic features.
- Key counts other than 4/6/7: counted (finding 7) but not collected locally; no held-out benchmark for 5K or 8K+ yet. The ranked statistics say the rhythm should not thin out with more keys; the dual-stage layout of 12K+ (two stages, one per hand or per player) is not modelled.
- Fast bursts (1/6, 1/8) and triplets: the audio features carry no information about where ranked mappers write them (AUC 0.51).
- Architectures that need a GPU (hierarchical / key-conditioned Transformers, discrete diffusion, VQ-VAE): not trainable here.

## Next steps
1. Expression where rhythm is not the limit: the AI engine's character profile per energy group (it already has the rhythm), and Quick rules' energy-group chords as an option for players who prefer the ranked character over the closest rhythm match.
1b. Character profile of the AI engine per energy group (the default engine), on full songs when a faster machine is available.
2. Confirm the 7K AI boost (0.4) on more songs before a release (verified on 6).
3. Ship the hybrid engine (examples choose columns) if the full evaluation suite agrees.
4. Jacks and movement per musical state; section repeat labels for consistent patterns in repeated sections.
5. Research dashboard: sound features over time, emotion curve, density, lane use, latent space (measure embeddings), ranked vs generated.
6. Survey of key counts 1K–18K in the dataset and the osu! file format.
