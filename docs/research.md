# maniamap research notes

Guiding idea: translate music into the physical and emotional experience of playing it, not just into notes. Key counts (1K–18K) are different degrees of freedom for expressing music, not output widths.

These notes record hypotheses, experiments, results (including failures), open problems and plans. Every number is measured on **held-out songs** (beatmap set id % 3 == 0; training uses the rest, so a song is never on both sides) unless it says otherwise. Scripts are under `scripts/bench/`; each one states how to reproduce its numbers.

## Constraints

- Development machine: 4 CPU cores, no GPU. Training large generative models (Transformers, discrete diffusion, VQ-VAE) from scratch is not practical here. Fine-tuning the existing model with LoRA took about 3 hours for 300 steps. Architectures that need a GPU are planned and documented, not claimed.
- Data: about 3,000 ranked songs with 4K, 6K and 7K maps (project-riz/osu-beatmaps; research use only). Other key counts have not been collected yet, so nothing here claims quality for them.
- Everything runs locally; no paid APIs.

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
- **Mid 7K (2.3–4.3 stars): the raw AI output was 0.84 stars under the target on every section, and the adjustment added 29% of the notes by rule.** So almost a third of those charts was not the model's. Fix in progress: a 7K difficulty boost on the model input below 5.5 stars (`starBoostAt` in `src/ai/defaults.ts`), being checked with an AI run.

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

Ranked mappers let calm parts breathe (single notes, holds, one hand) and open up at the climax (chords, both hands). The generator did the reverse: chord size came from each sound's strength across the whole song, so the few rows of a calm part, mostly on strong downbeats, became chords, while dense peaks were mostly single notes. Being tuned: chord score scaled by the music's energy (`CHORD_ENERGY`) and long-note heads favoured in calm (`LN_CALM`), in `generate.ts` / `longnotes.ts`.

### 5. Map by example (vector search)
`src/automap/retrieval.ts`: each measure as a 66-dimensional sound vector (onset strength and low/mid/high energy on a 1/4-beat grid, loudness, brightness, all relative to the song); 71,683 measures from 298 training songs (7K).
- Copying the nearest ranked measures: pattern mix much closer to ranked maps (7K ~6★ skill distance 0.276 → 0.232), but rhythm F1 0.817 → 0.734: the copied timing belongs to another song.
- Stretch matching (neighbouring measures) and blending (rows supported by other top matches) help slightly at 6+ stars.
- **Hybrid** (Quick rules decides when, the examples decide which columns): pattern mix 0.276 → 0.259 (40 songs better, 18 worse), 6+ stars 0.253 → 0.241, rhythm −0.005, dirt up to the ranked maps' level. Not shipped yet.

### 6. Tempo
- With the detected tempo instead of the ranked one, rhythm F1 drops by about 0.01; an octave error costs nothing, a 3:2 or wrong tempo costs a lot but is rare.
- Picking the octave family first (shipped in 1.3.3): errors other than an octave 11 → 6 of 617 held-out songs.

## Experiments that did not help (kept for the record)
- Retraining small linear models (rhythm, style, energy, tempo) on 3× the data: ±0.003.
- Larger rhythm hidden layer (64 units, 6 passes): 0.862, same as 32 units.
- 7K LoRA on twice the hard 7K maps: worse than plain V32 on every measure (fast jacks 50 vs 18).
- Fewer shape repeats (repeat scale 0.3): matched the ranked repetition rate but worsened 7K pattern mix on most songs.
- 4K speed-mode chords and earlier minijacks; 6K long notes at 0.1 or 0.15 without longer holds: training-only gains.
- Per-key style models for 6K/7K: no better than the shared one.

## Open problems
- Jacks: ranked 7K maps keep 13–20% jack rows at every energy level; the generator far fewer in active parts.
- Movement: the generator moves more than ranked maps at the climax.
- Symmetry and the deliberate breaking of repetition are not modelled yet.
- Emotion space beyond energy: valence (mode, harmony), tension (dissonance, rising density), complexity, surprise; needs chroma and harmonic features.
- Key counts other than 4/6/7: no data collected yet. First step: the key-count distribution in the dataset and the osu! client's support and file format for 1K–18K and co-op.
- Architectures that need a GPU (hierarchical / key-conditioned Transformers, discrete diffusion, VQ-VAE): not trainable here.

## Next steps
1. Tune and ship the chord-energy and calm-LN expression rules if held-out rhythm and patterns hold.
2. Verify the 7K AI difficulty boost with an AI run.
3. Ship the hybrid engine (examples choose columns) if the full evaluation suite agrees.
4. Jacks and movement per musical state; section repeat labels for consistent patterns in repeated sections.
5. Research dashboard: sound features over time, emotion curve, density, lane use, latent space (measure embeddings), ranked vs generated.
6. Survey of key counts 1K–18K in the dataset and the osu! file format.
