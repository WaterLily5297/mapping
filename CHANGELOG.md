# Changelog

## Unreleased

Chart generation is unchanged.

- Documentation: a shorter README; `docs/research.md` is now an overview of research questions, data, splits and limitations, with the Quick rules findings in `docs/research/rules-engine.md` and related work in `docs/research/related-work.md`. The technical guide lists known determinism issues. `experiments/v33/HANDOFF.md` is merged into its RUNBOOK.
- Interface: no decorative icons in section headings, flat tabs in the Editor's right panel, plain-text audio readouts, "Audio intelligence" renamed to "Audio analysis".
- CLI help: the `vibe` command is no longer listed in the middle of `automap`'s options, and `ai-status` sits with the AI commands.
- Removed the unused `/api/ai/cues` server route and unused helpers (`bpmAt`, `riseTimeMs`, `inverseAudioSalienceAt`, `_setSyncLead`).

## 1.17.0 — 2026-12-06

Chart generation is unchanged from 1.16.0; this release changes how the app looks and adds test play to the Editor.

- **Test play in the Editor.** Play the chart from the cursor with **Test play**, **Ctrl+Enter** or the Design & Replay button, using the live-mapping keys (4K: DFJK); **Esc** stops and returns the cursor. Every key press is judged as it happens (MAX/300/200/100/50/MISS) with combo, accuracy and recent hit errors drawn over the field; hit notes disappear, missed notes fade and a held LN's head stays on the judgement line. An **Offset (ms)** input next to OD shifts the play clock for late audio and is remembered in the browser. Each run still lands in the Design & Replay run list and heatmap. Batch judging gives the same results as before (`LiveJudge` in `src/tools/judge.ts`). Real keyboard play with real audio latency has not been checked yet (#65).
- **Notes use the Personal Jade skin.** The result preview, the style cards and the Editor draw notes with the maintainer's own osu! skin "Personal Jade - All Modes" (four bundled images, column layout from its `skin.ini`, 1K–18K). Snap-colour mode keeps the coloured built-in notes, and the built-in notes are drawn until the images load. Credited in `THIRD_PARTY_NOTICES.md` (#63).
- **A quieter interface.** The decorative HUD look is gone; the palette stays (#61, #62, #64, #66):
  - Removed the hidden Japanese labels, the hero title, the yellow name plates with hazard stripes, corner ticks and brackets, and the grid background. Long explanatory copy is shortened or moved into tooltips. The app bar shows only `maniamap <version>`.
  - Nested boxes inside cards became hairline-separated rows; pills and badges became plain text. Uppercase condensed type remains only in the logo and the view tabs.
  - Spacing follows a 4px grid, the app bar is 48px, and the Studio settings tiers (Basics, Strict constraints, Fine tuning) can be folded (they start open). Editor tabs are flat with an accent underline.
  - Controls no longer move or glow; numbers use tabular figures so they don't shift while sliders move.
  - Fixed: the Difficulty slider's track was invisible.
  - Removed the Workbench quick-jump buttons `3:25.17` / `3:46.00`, which were debug leftovers for one song.

## 1.16.0 — 2026-12-04

Charts made with the default settings are the same as in 1.15.1; everything below is opt-in or outside the app.

- **V33 experiment fixes (separate from the app).** The truncated-window flag counts typed context markers once (#54), failed and not-run generations stay in the metric means instead of being dropped (#55), every planned diagnostic run is kept in the case files (#56), and the pinned V32 snapshot's `gamemode=3` folder is loaded directly (#57).
- **Mania-only V32 experiment (separate from the app).** `experiments/mania-only/` compares V32 as maniamap runs it with V32 that never samples osu!standard, taiko or catch tokens (`mania-only-vocab.patch`, an opt-in upstream flag) and with V32 that loads only the mania checkpoint, also for timing. `run_compare.py` records time, GPU and RAM peaks, note counts and reproducibility per arm. Nothing has been measured on a real GPU yet; see `experiments/mania-only/README.md`.

## 1.15.1 — 2026-12-04

- **AI charts keep their chords again.** 1.14 added a post-processing step that copied each bar's chord sizes from an earlier bar whose audio "looked alike". The audio profile it compared is coarser than a bar (one value per 0.6–1.4 s), so nearly every bar matched: on a 4K Chordjack chart 364 of 380 bars matched, 1,576 of 4,359 notes were removed and the chart fell from 7.32★ to 3.98★, and the result card did not list the step (the CLI even reported the notes as "overlapping"). The step is now off by default and shown in the post-process trace; turn it on with `--same-audio-counts` (CLI) or `sameAudioCounts: true` (API). The overlap count now counts only overlaps.
- **Compare releases on one chart.** `npx tsx scripts/bench/release-compare.ts CHART.osu|.osz SONG.mp3 --refs v1.13.0,v1.14.0,HEAD` runs each release's AI post-processing on the same chart and song and prints notes, chord sizes, stars, loops and the steps that changed notes. No GPU needed.
- **Select mode (opt-in).** `--select` (or `"select": true`) generates several V32 candidates and keeps the best one as V32 wrote it; the rewriting post-process steps only score candidates. `--critic v32` adds a teacher-forced V32 score and `--shape-distance` a distance to the ranked shape mix. Untuned and not yet measured on real V32 runs; see `docs/select-mode.md`. Without `--select`, output is unchanged.
- **V33 experiment (separate from the app).** `experiments/v33/` holds the skeleton-constrained arrangement and arranger-model research with a runbook for local GPU runs; `upstream-contrib/` holds an opt-in mania hold-legality patch for Mapperatorinator. The app still uses V32.

## 1.15.0 — 2026-12-04

- **Train tab: datasets and LoRAs from the app.** A new **Train** view builds a dataset from your own maps (`maniamap lora-dataset`, with key filters, tags, key-conversion and LN copies, the quality gate and dry runs) and trains a style LoRA for the default V32 model (`maniamap lora-train`: preset, steps, batch, grad-acc, rank, learning rate, save-every, precision, resume). Jobs run on your computer with live output; Stop works like Ctrl+C (the latest LoRA checkpoint stays usable). Finished LoRAs appear in Generate's LoRA list. An optional panel runs the V33 experiment's `experiments/v33/run_all.sh` from a checkout you name and shows its steps, audit, teacher-forcing diagnostics, dev curves with the selected step, and the generation comparison. Values are passed exactly as typed (empty = the command's default); values that look wrong, a changed regression limit after dev results exist, and `FINAL=1` must be confirmed but are never changed. `src/train/`, `src/ui/trainpanel.ts`, `/api/train/*`.
- **The Reference view scrolls.** Everything below the first screen of the Pattern Reference Library is reachable again, the inspector stays pinned with its own scroll, and the view tabs and the editor's workspace bar stay on screen in narrow windows.

## 1.14.0

- **Pattern Reference Library & Arrangement Engine (`1K–18K`).**
  - Added a dedicated frontend **Reference** view (`#view-reference`, `src/analysis/patternlib.ts`, `src/ui/refpanel.ts`, `src/ui/refstore.ts`, `src/ui/refaudition.ts`) styled to match the industrial field-terminal UI and rendered in pure SVG (`referencePatternSvg` in `src/ui/svgviz.ts`).
  - Ships with 24 canonical, copyright-free osu!mania arrangement archetypes across **Flow & Stream**, **Chord & Emphasis**, **Tech & Motifs**, **LN Architecture**, and **Good vs Bad** modding contrasts — each with musical context, fingering mechanics, pitfalls, validated V32 tags, live 1K–18K adaptation (including 4-hand co-op on `11K–18K`), mirror/shift controls, kinematic flow overlay, and zero-asset Web Audio synth hitsound audition.
  - Supports a browser-local personal reference library (`IndexedDB` with `localStorage` fallback + JSON export/import + local `.osu`/`.osz` snippet import), saving any 1–8 beat Editor selection, matching Editor selections against the database (`findSimilarReferences`), inserting snapped arrangements at the Editor cursor (`insertReferenceAtCursor`), rearranging an Editor selection's column flow while preserving exact timestamps and LN durations (`applyArrangementToSelection`), and pinning a reference pattern directly to a Studio Part-by-Part section (`applyReferencePatternToSection`).
- **Dynamic section SV templates, sustain-aware LN tail trimming, recurring-section continuity, Editor tab grouping & AI post-process step trace.**
  - Added Ranked-readable section SV dynamics templates (`applySectionSvTemplate` in `src/tools/sv.ts`, Editor **SV** tab `#sv-sec-preset` / `#sv-sec-apply`) driven by Audio Intelligence sections (`subtle-dynamics`, `climax-lift`, `drop-breath`), touching green lines only in one undoable step.
  - Added sustain-aware harmonic LN tail alignment (`alignLnTailsToHarmonicDecay` in `src/automap/longnotes.ts`), recurring-cluster section continuity (`harmonizeRecurringSections` in `src/ai/sections.ts`), grouped Editor sidebar tabs (`Chart` / `Compose` / `Analyse & Test`, preserving every `#tabs button[data-tab]` selector), and structured per-step post-process tracing (`PostprocessStepTrace` in `src/ai/postprocess.ts`, exposed via `/api/ai/jobs/:id` `postTrace` and displayed in Studio's result card).
- **Suggest from audio at cursor** in the Editor and Reference Library. Get four arrangement suggestions for the bar under the playhead, drawn from the built-in library and your saved local snippets.
- **Apply reference flow** in Studio. Turn it on for a section with a pinned reference to borrow its lane order while keeping the generated rhythm.
- **More musical difficulty adjustments.** Lowering the target removes unsupported notes in quiet passages first. Raising it fills prominent missed accents before adding weight to charted beats. Repeated bars with matching audio keep more consistent note counts while their lane arrangements can vary.
- **Learned lane placement for 5K, 9K, and 10K.** Ranked lane placement uses weights fitted separately for these layouts.

## 1.13.0 — 2026-12-03

- **A new industrial look.** The whole app (Generate, Editor, Compose Workbench) now reads like a field terminal: light ceramic panels in light mode and graphite in dark mode, ink text, 1px hairline frames with corner ticks and brackets, square controls with cut corners on the main actions, and one signal yellow for the main action and the current tab, with teal for selection. Section labels have an index bar and an uppercase condensed title; panel headers are yellow plates with a hazard-stripe tail; numbers and data labels are monospace. The playfield, song bar, audio dashboards and Workbench canvases use the same yellow and teal accents (`src/ui/palette.ts`) and stay dark. An original theme: no game logos, art or fonts are used. Fonts: Barlow Condensed and JetBrains Mono replace M PLUS Rounded 1c (all bundled, nothing is loaded from the internet). Every id, class used by scripts and keyboard shortcut is unchanged.
- **Editor zoom you can set.** A Zoom control in the editor's toolbar: a logarithmic slider, − / +, "fit 2 / 4 / 8 / 16 beats" and reset, with a readout (percent of the default, the 1/4 spacing in pixels at the cursor's BPM, seconds on screen). Ctrl+wheel and + / − move the same slider, and the zoom is remembered in the browser. The default spacing is wider: 0.6 px/ms instead of 0.45 (1/4 notes at 180 BPM 50 px apart instead of 37). `src/ui/zoom.ts`.
- **Analysis tab (Compose).** The whole song analysis in one place, as numbers and tables (`src/ui/songanalysis.ts`): overview (length, every tempo, meter, genre, closest Ranked type, natural difficulty range, AI tags), every Audio Intelligence summary value as bars (bands, percussive/harmonic, brightness, stereo width, pan bias, dynamics, 1/2 · 1/4 · 1/3 · bursts, syncopation), each section with its mood, energy, percussion, ceiling (★, MSD, NPS, chord size, density), transition, onsets, cues per group, drum breaks, parts playing and the chart's NPS against the ceiling (over-stuffed sections highlighted), the song structure, cues per group, drum breaks, onsets and the busiest second, instruments (playing and leading time) and annotated parts. "Analyse everything" runs the structure, cues (in the Compose worker), onsets and instruments in turn; times are buttons that seek. The Audio intelligence dashboard moved here from Sources (same ids). Read-only.
- **Parameters and result (Workbench).** After a preview: target vs result (★ against the target ±0.10, and the ranked playability limits for that ★ and key count: shortest lane repeat, shortest row gap, largest chord), what the preview has (notes/s, busiest second, holds, mean chord, lane balance, direction kept, notes moved off their lane, sounds left out), notes per lane, and every setting used with its default, whether it was changed and what it acts on (Strict modes list their own settings and mark ★ as a readout). `src/ui/genparams.ts`.
- New browser check `scripts/e2e/editor-display.mjs` (1K, 4K, 18K), run in CI.
- **Your settings are followed strictly.** A value you set is no longer lowered, raised or dropped by an automatic safeguard; the safeguard warns instead (`src/ai/resolve.ts`):
  - Target ★ above the song's natural ceiling is kept (Studio AI / Quick rules / Sound-driven, whole song and per section). The ceiling still shapes where notes go, and in Sound-driven a ceiling trim is kept only while the stars stay on your target. Before, the target was lowered to the ceiling unless *Allow overmapping* was on.
  - `style/dump` in Style tags is sent as asked (before: moved to the avoided tags unless *Allow overmapping* was on).
  - A CFG you type is sent as typed inside its input range 0–5, with a warning when it is outside V32's stable range (before: capped at 1.2 with avoided tags only, 2–3 otherwise, raised to 1 below 1). An empty CFG stays adaptive as before.
  - A Chordjack section where you turned fast jacks off keeps them off, with a warning (before: turned them on).
  - Conflicts between two of your own settings are resolved as before (Max over Min, a typed NPS / chord / LN % over the ★ the model is asked for) and reported.
- **Less pattern repetition in generated charts (1K–18K, every engine).**
  - Motif reuse (`applyMotifSymmetry` for Quick rules, `applyChartMotifSymmetry` for AI and sound-driven charts) copied the first bar of a rhythm onto every later bar with that rhythm, so steady passages became one bar (or one bar and its mirror) looped for the whole passage. A motif now plays in at most 4 bars in a row (`MAX_CONSECUTIVE_REUSE`, A A' A A'); the next bar keeps its own columns and starts a new motif.
  - New loop control `src/automap/repetition.ts`: `measureRepetition` finds bars that only repeat a loop (a bar, a mirrored pair, or a cycle of a few rows that runs across bar lines, as V32 makes on steady rhythms) and `varyRepetition` gives every bar past the second play another lane order. Only columns change: row times, chord sizes and hold lengths stay, and a variation is kept only if it adds no faster jack, no hold overlap, no 3-note hand and (5K+) no wider hand movement. Runs in AI post-processing (whole song and each section), after Force my patterns and in Quick rules (not with stereo direction). Asking for `expression/repetition` allows a third play; `maniamap ai --keep-loops` turns it off.
  - `scripts/bench/repetition.ts` reports loops in any `.osu`/`.osz` before and after.

## 1.12.0 — 2026-12-03

- **SVG icons and charts across the UI.**
  - One SVG sprite in `index.html` (`<symbol id="i-…">`, 1.8 stroke, `currentColor`) and `src/ui/icons.ts` (`icon`, `iconEl`, `setButtonIcon`, `setPlayState`, `starBadgeHtml`, `setStarText`) replace the Unicode and emoji glyphs (play/pause, refresh, undo/redo, close, check, warning, arrows, stars) in Studio, the Editor, the Compose Workbench, the Sections panel, Mod Check and the report. The play button now carries `data-state="playing" | "paused"`.
  - `src/ui/svgviz.ts` draws the 1K–18K pattern preview (lane numbers, LN bodies, chord links, the 11K–18K co-op divider), the difficulty curve with a hover readout, radar and bar charts (MSD skillsets, Feel dimensions, Patterns), target vs result, the section timeline (breaks, draggable boundaries, issue dots, playhead), the hand split and the empty state. The 60 fps playfield, preview and waveform canvases stay canvases.
- **Generation parameter resolution.** `src/ai/resolve.ts` (`resolveGenerationParams`) settles Target ★/MSD ± tolerance, per-section Min/Max NPS and chord, LN %, fast jacks, presets, Style Card, ShapeMix, Force my patterns, SongCeiling / Allow overmapping, reference charts and AI Advanced Settings in one documented order (Max over Min, typed constraints over the ceiling, the ceiling over the target). Every contradiction is resolved safely and reported with its pipeline stage in Studio (warning badges, live in the settings and on the result) and in CLI logs.
  - Adaptive CFG: neutral requests stay at `cfg_scale 1`; negative-only tags are capped at 1.2 so they no longer push V32 out of distribution; positive tags default to 1.5.
  - Sections: V32 gets a 3.3 s pre-roll and 1 s post-roll and only `[t0, t1)` is kept; seams snap heads and LN tails to the beat grid; `enforceSectionConstraints` thins and fills by onset/accent strength (`src/ai/accent.ts`) while keeping hands (including 4-hand co-op) balanced.
  - Calibration: `guardedFitDifficulty` (`src/ai/calibrate.ts`) aims at the near edge of the tolerance band and edits at most 35% of the notes, so V32's chart is not over-processed.
  - Studio settings are grouped as Basics / Strict constraints / Fine tuning, with chips naming the stage each setting acts in (before the model, picking, after generation).
- **Part-by-part (section-by-section) chart generation, live visual pattern examples, reference chart profiling, strict per-section constraints, and clean seam stitching (1K–18K).**
  - Added `src/ai/sections.ts` and Studio **Part by part (Sections)** mode (`src/ui/sectionpanel.ts`, `index.html`, `src/ui/studio.ts`, `src/ui/worker.ts`, `/api/ai/jobs`, `/api/ai/cues`, CLI `--sections` / `--sections-file` / `--regen-section --base`):
    - Auto-plans editable sections from Audio Intelligence sections and detected musical breaks (`MusicCues.breaks`), turning clear breaks into `Break / Rest` sections so V32 rests cleanly where the music breaks; users can also split at the playhead, split/merge sections, add custom ranges, or type exact `m:ss` boundaries.
    - Provides 12 specific, plain-English pattern presets (`Auto`, `Clean Stream`, `Jumpstream`, `Handstream`, `Chordjack`, `Tech / Splits & Snaps`, `Bursts & Fills`, `LN Hybrid`, `Full LN`, `Inverse LN`, `Stamina / Speed`, `Break / Rest`) backed by existing pattern engines & validated V32 descriptors, with a live HiDPI **1K–18K visual key-pattern example preview** right inside the section editor.
    - Supports loading any local `.osu`/`.osz` **reference chart** (`analyzeReferenceChart`, `settingsFromReference`, CLI `--ref`) to borrow its measured `XXY SR`, `MSD`, NPS bounds, chord caps, LN share, shape mix, and style tags per section or song-wide.
    - Enforces strict per-section generation constraints (`Min NPS`, `Max NPS`, `Min Chord`, `Max Chord`, `LN %`, `Allow fast jacks`, CLI `--min-nps` / `--max-nps` / `--min-chord` / `--max-chord`) cleanly inside `[t0, t1)` across `1K–18K` without disturbing outside notes.
    - Supports regenerating **one section** while keeping all other sections untouched, with clean seam stitching (`stitchSections`: trims crossing LN tails with a safe release gap, removes seam overlaps, eliminates unintentional cross-seam fast jacks without moving timestamps, and preserves snap alignment).
- **Fixed AI V32 generation quality regressions.**
  - Fixed invalid V32 descriptor names (`style/ln`, `style/stream`, `style/tech`, `style/hybrid`, `style/rice`) in `src/automap/songceiling.ts` and stopped default V32 runs from auto-injecting negative-only `avoid` descriptors that forced `cfg_scale = 1.5` without positive targets.
  - Replaced blind column-0 chord trimming in `enforceSectionCeilings` with jack-free, hand-balanced surviving-note selection (`1K–18K`), restricted automatic V32 post-process trimming to over-stuffed `Calm` sections guarded by objective cleanliness & hand kinematics, fixed LN hold transfer overlaps in `src/ai/forcepatterns.ts`, and relaxed whole-song `fitDifficulty` mutating V32 charts already within tolerance.

## 1.11.0 — 2026-12-02

- **AI Advanced Settings.** Studio's AI options, and `maniamap ai --advanced settings.json`, steer generation with separate controls:
  - instrument priority (drums, bass, vocals, melody), estimated from the mix;
  - onset precision;
  - timbre sensitivity;
  - melody following;
  - Sound Direction;
  - break following;
  - keystroke feel (chord weight, jack tolerance, hand balance);
  - expressiveness;
  - explicit model values (temperature, top-p, CFG, timeshift bias);
  - best candidate per section.

  They act at three points: the model's sampling and tags, the choice among Best-of-N candidates, and careful edits afterwards. An edit is kept only if the chart stays as playable, and the edits come after the star fit, so it cannot undo them. Every default leaves generation exactly as before. The result card shows the score per criterion before and after, the breaks found, and every edit.
- **Force my patterns.** The AI keeps its rhythm, and its rows are placed again with your style card, pattern mix and style tags by the Quick rules pattern engine. Each requested tag is checked before and after. `skillset/tech` is judged on rhythm, which forcing keeps, so the report says so and shows the share of tech shapes (jumptrills, split trills, brackets, anchors, chord rolls) before and after instead of a bare "not found". When forcing a thinner style would take the chart under your star target, the AI's chord sizes are kept. The requested-tag check is now made on the final chart, after forcing, the star fit and the edits (it used to be made before them).
- **Fixed: requests whose settings contradicted each other.**
  - `style/dump` (notes on nearly every sound) is sent to the model only when overmapping is allowed. Before, a wanted `style/dump` overrode the anti-overstuffing tags.
  - The automatic reference mapper is left out when you ask for a style. It was chosen by keys and stars only, and its own style could override yours. Studio and the CLI now both behave this way.

## 1.10.0 — 2026-12-02

- **Quality-gated LoRA datasets.** `maniamap lora-dataset` takes `--min-feel`, `--min-align`, `--min-kinematics`, `--min-flow`, `--min-mod`, `--min-sync`, `--min-ranked-sim`, `--min-msd` and `--max-msd`, and keeps only the charts whose multi-metric scores meet them. The scores are the same as `maniamap feel --batch-csv` (`src/analysis/qualitygate.ts`). `--scores feel.csv` reuses a batch run instead of rescoring. Converted and LN copies are made only from charts that passed, and unmeasured scores fail closed. Every decision and its reasons go to `quality-report.csv`. `--dry-run` gates without the AI install. `feel --batch-csv` output is byte-identical to before.
- **Song genre classification, per-section difficulty ceilings, inter-section relationship modeling & anti-overstuffing ("anti-Tera") across 1K–18K.**
  - Added `src/automap/songceiling.ts` (`classifySongGenre`, `estimateSongCeiling`, `enforceSectionCeilings`): classifies musical genre/style archetype from BPM + 6-direction `AudioProfile`, computes song-level and per-section natural `XXY SR` / `MSD` / NPS / chord-size ceilings across `1K–18K`, builds an inter-section relationship graph (cosine-similarity recurring-section clustering, consistent repeated verses, controlled `+8%–12%` recurring climax escalation, and `drop-impact` / `release-drop` transition handling), and surgically trims quiet-section empty-bar stuffing and weak-frame chord bloat while preserving strong accents and climax bursts.
  - Integrated into QuickRules (`target.ts`), SoundDriven (`sounddriven.ts`), Mapperatorinator V32 (`postprocess.ts`, `/api/ai/jobs`, CLI `--fit-ceiling`), and `maniamap feel --audio` ceiling diagnostics without touching Strict Vibe Mapping v2 (`src/vibe/*`) or importing standalone Feel-Scoring (`src/analysis/feel*.ts`).
  - Surfaced in Studio and Editor **Audio Intelligence** (`audiopanel.ts`, `studio.ts`, `main.ts`, `index.html`): displays detected genre, expected natural ceiling (`XXY SR` / `MSD`), per-section ceiling step curve overlaid on Track 4, clickable structural section pills (`Calm A1 ≤…★`, `Climax B2 (+8%) ≤…★`), over-ceiling warnings, a one-click **Fit ceiling** button (`#st-fit-ceiling`), and a default-on **Respect section ceilings (anti-overmap)** toggle (`#st-respect-ceiling`).
  - Added native section-relationship rhythm & chord shaping inside QuickRules (`generate.ts`: pre-drop build ramps, `drop-impact` downbeat accents, `release-drop` quiet breaths, and `Calm` chord caps), automatic genre anti-dump negative descriptors for Mapperatorinator V32 (`studio.ts`, `cli.ts`), an explicit **Allow overmapping / over-stuffing** toggle (`#st-allow-overmap` in Studio, `--allow-overmap` in CLI) that completely bypasses song & section ceiling limits when high-density dump charts are desired, `section-overmap` & flat-contrast auditing in `modcheck.ts` / `auditSectionContrast()`, and a live **Section Ceilings & Contrast Audit** + one-click undoable **Trim over-stuffed sections** tool (`#mod-trim-overmap`) in Editor **Check**.
- **Beat-sync / osu!mania Mod Self-Check, fine-grained XXY SR / MSD targeting, multi-directional Audio Intelligence dashboard, and batch chart scoring.**
  - Added read-only beat-sync & osu!mania RC / modding-forum self-check plus surgical in-place fixer (`src/analysis/modcheck.ts`, Editor **Check** tab `#mod-run` / `#mod-fix-all`, CLI `maniamap feel --mod [--audio song]`): detects ghost notes, missed musical accents, off-snap timing drift, LN over-extension into silence, same-hand LN tail staggers, micro-LNs, unintentional fast stream jacks, and chord-loudness mismatches, applying surgical single-note edits (`Delete`, `Snap`, `Trim`, `Move lane`, `+ Add`) without ever replacing whole patterns (100% `Ctrl+Z` undoable).
  - Added bidirectional `XXY SR` (Star Rating Rebirth) ↔ `MSD` (Overall + 7 skillsets: stream, jumpstream, handstream, stamina, jackspeed, chordjack, technical) difficulty calibration across `1K–18K` (`src/analysis/msd.ts`), wired into Studio fine-grained Scale / Exact Target / `±Δ` Floating Tolerance controls (`#st-diff-scale`, `#st-diff-exact`, `#st-diff-tol`), Generate report & Editor Check readouts, and CLI `--msd` / `--tol`.
  - Added 6-direction multi-dimensional Audio Intelligence (`src/automap/audiofeatures.ts`) extracting 4-band frequency energy (Sub/Bass, Low-Mid, Vocal-Mid, High-Air), percussive vs. harmonic separation, stereo spatial panning & Mid/Side width, spectral brightness & checkerboard timbral novelty, dynamic range dB & auto-segmented musical sections (`Calm` / `Groove` / `Build` / `Climax`), and rhythmic subdivision / triplet / syncopation profiles, surfaced via a shared click-to-seek HiDPI 4-track Canvas dashboard (`src/ui/audiopanel.ts`) in both Studio (`Generate`) and Editor (`Sources`).
  - Upgraded `maniamap feel <file|.osz|dir>` (`src/cli.ts`) for high-throughput recursive directory batch feeding (`--align --kinematics --msd --mod --batch-csv out.csv --json`), exporting per-chart multi-dimensional scores (Feel, Alignment, Kinematics, XXY SR, MSD + 7 skillsets, Mod/Sync) in a single pass. Strict Vibe Mapping v2 (`src/vibe/*`) remains 100% untouched.
- **Mapperatorinator V32 decoding, 1K–18K post-processing, and Best-of-N optimization.**
  - Calibrated V32 decoding defaults (`AI_DECODING = { temperature: 0.78, topP: 0.85 }` vs stock `0.90/0.90`) in `src/ai/mapperatorinator.ts` and exposed `--temp`, `--top-p`, `--timeshift-bias`, and `--no-align-motifs` in `src/cli.ts` and the local `/api/ai/jobs` endpoint (verified on CUDA GPU across open-license recordings: eliminates stray 4K fast jacks and lifts Feel & Alignment across 4K/7K/10K).
  - Upgraded `src/ai/postprocess.ts` across all `1K–18K`: always runs zero-onset-change `alignLnReleases()`, extends stream `breakFastJacks` from `7K`-only to `7K–18K` (automatically skipped when explicit jack skillset tags are requested), and adds objective kinematics- & cleanliness-guarded long-range phrase motif unification (`applyChartMotifSymmetry`) to bridge V32's 3.3 s lookback window without changing note timestamps, LN durations, or importing the standalone Feel-Scoring model (lifting live V32 4K/7K/16K outputs into Tourney-Ready 83–85.5 alignment).
  - Upgraded `src/ai/bestof.ts` to rank Best-of-N AI candidates by combined audio quality (`chartQuality`) and objective Hand Kinematics + 2K cyclic flow (`analyzeKinematics`, keeping standalone Feel-Scoring strictly read-only), and added `-1.0★` difficulty calibration for sparse `1K` and `2K` in `src/ai/defaults.ts`.
- **Tournament / Ranked quality alignment, phrase motif symmetry & beam refinement (1K–18K).**
  - Added `src/automap/phrasemotif.ts` (`applyMotifSymmetry`, `applyChartMotifSymmetry`, `alignLnReleases`) integrated into QuickRules (`generate.ts`), SoundDriven (`sounddriven.ts`), and PlayableDraft (`playabledraft.ts`): detects slot-aligned repeating bars across `2K–18K`, reuses and alternates left-right mirrored motifs (`A → mirror(A) → A`) for exact, layered-chorus, and hand-balanced thinned-subset repeats, preserves core motif backbones under layered chorus chord augmentation (with odd-K center-lane overload protection and 4-hand `11K–18K` coop hand caps), adds phrase-boundary turnaround fills (`bar % 4 === 3`), cleans awkward 12–45 ms same-hand LN tail staggers, and applies bounded look-ahead bar-window beam refinement (`LoopGuard`-protected) without touching Strict Vibe Mapping v2 (`src/vibe/*`); also calibrated `1K–3K` `limits()` same-lane jack floors and `2K` accent-gated chord sizing in `sounddriven.ts`.
  - Added standalone Tournament / Ranked alignment evaluator, deterministic Top-K reranker (`--align-rerank`), read-only Editor Patterns alignment card, in-editor Compose A/B pairwise preference review with live A/B alignment scores and in-browser Bradley-Terry weight calibration (non-strict previews only), and CLI/benchmark toolkit (`src/analysis/tourneyalign.ts`, CLI `maniamap feel --align`, `scripts/bench/tourney-align.ts --bench-1k-18k / --ref / --export-pairs / --fit-prefs`).
  - Generalized human-ranked lane arrangement (`lanescore.ts`, `learnedlanes.ts`, `train-lane-model.ts`) from `4K`/`7K`-only to all `2K–18K` (exact trained tables preserved on `4K`/`7K`, 4-hand coop geometry and O(K) `rowGeometry` for `11K–18K`, 3+ same-hand chord guards, and band/link-safe `MusicChart` motif reuse via `applyMusicChartMotifs`), plus 4-bar phrase grammar smoothing in `autoStyles` (`generate.ts`).
  - Calibrated against **577 real public osu!mania Ranked/Approved/Loved charts** streamed from `project-riz/osu-beatmaps` (`4K–16K`, aggregate statistics only, zero audio/chart files committed): added held-out-validated `6K` (`1.9214 → 1.9100` NLL over 6,888 rows) and `8K` (`2.8031 → 2.5517` NLL) human-ranked lane-transition tables to `src/automap/lane-model.json`, added built-in real Ranked aggregate reference distributions (`src/analysis/ranked-reference.json`) powering out-of-the-box `rankedSimilarity` in `evaluateTourneyAlignment` / `maniamap feel --align` / Editor, calibrated wide-key (`8K–18K`) default LN scaling to match real Ranked wide-key LN density (`10K` 12.5% vs real 11.2%), and verified real held-out Feel-Scoring accuracy (`100.0%` on 4K real charts, `97.6%` on Multi-K real charts, `0` leaks).
  - Added objective Hand Kinematics & 2K Cyclic Geometric Flow analyzer (`src/analysis/kinematics.ts`, CLI `maniamap feel --kinematics` / `--align`, read-only Editor readout, and asymmetric-strain awareness in `phrasemotif.ts` / `rerankForTourneyAlignment`): classifies one-hand intervals by both absolute ms and relative IOI ratio into chord/slur/split with asymmetric left-vs-right strain for 2- and 3-note groups (ignoring cross-hand rest boundaries), decomposes `>4`-note one-hand runs into atomic 2/3/4-note micro-components, detects quasi-linear hidden anchors (non-uniform similar spacing interleaved with other lanes via CV + $R^2$), and runs an O(N·K) `2K`-replicated `K`-width cyclic sliding window to count linear (including wrap-around staircases), parabolic, logarithmic, and parallel (including hollow-middle split-edge) geometric flows across `1K–18K` (Strict Vibe v2 `src/vibe/*` remains 100% untouched).
  - Surfaced full read-only Ranked/Tourney Alignment & Hand Kinematics visualization across the web/desktop UI without changing any existing Feel E2E selectors: toggleable Editor lane & overview overlay (`src/ui/editor.ts`) rendering hidden anchor rails, 2K cyclic geometric flow polylines, and asymmetric squeeze brackets behind notes; collapsible Patterns analysis cards with clickable jump-to-spot kinematics hotspots (`index.html`, `src/ui/main.ts`, `src/ui/style.css`); Studio Generate report card (`src/ui/report.ts`, `src/ui/studio.ts`); and Compose non-Strict best-of-3 alignment rerank (`#gen-align-rerank`) plus A/B "Jump to diff" (`#gen-pair-diff`, `src/ui/compose.ts`, `src/ui/composeworker.ts`).
- **1K–18K playable chart ergonomics & full-range Feel-Model training.**
  - Upgraded playable chart generation across all 18 key counts (`1K–18K`) in QuickRules (`patternize.ts`), SoundDriven (`sounddriven.ts`), MusicChart (`musicchart.ts`), and PlayableDraft (`playabledraft.ts`): extended stream locality and one-hand run caps from 7K-only to all `7K–18K`, replaced one-sided outward chord expansion with cross-hand balanced chord placement (preventing 3+ finger one-hand overloads while respecting stereo Sound Direction and melodic leaps), added anatomical 4-hand coop hand tracking for `11K–18K`, and balanced even-K centre notes in PlayableDraft. Strict audio mode (`src/vibe/*`) remains 100% untouched and independent.
  - Extended the standalone Feel-Scoring model (`feelmodel.ts`, `train-feel-model.ts`, `feel-params.json`) with 4-hand 2-player coop biomechanics for `11K–18K` and retrained from random initialization (`seed=42`, zero manual labels, zero external weights) across every key count from `1K` to `18K` (`540` built-in references, `2,016` train / `504` held-out validation pairs, `97.22%` pairwise accuracy, `0.9253` ROC-AUC, byte-exact reproducible).
- **Native desktop packages.** A Windows installer (`setup.exe`, per user, with uninstaller) and a Debian/Ubuntu `.deb`, plus portable folders for both, now carry their own Node.js runtime, so no Node.js install is needed. CI builds them on every change, installs them the way a user would, runs a memory and runtime stress check on a 6-minute dense song, and uninstalls them. They are code-signed when signing keys are configured.
- **Real-audio benchmark in CI** on six open-license recordings (CC BY / public domain, downloaded at a pinned commit and checked by SHA-256). It checks lossless round trip, determinism, runtime and memory for strict audio mode and reports its numbers against a baseline. Listening and playtest sign-off stays a manual checklist.
- **Feel score in the editor and the generators (read-only).** The Patterns panel shows the standalone feel score of the open chart, its six sub-scores, a feel-over-time strip and the roughest spots (click to jump). The overview gets a matching strip and the lanes get small marks at those spots. The Generate report has a Feel card, and `automap` (rules, sound, AI, MuG) prints a feel line. The score is computed after a chart is finished and is never used to choose, move or remove notes. Strict audio mode is not scored.
- **Feel training takes real charts and replays with leak-free grouping.** `train-feel-model.ts --charts … --osr …` groups charts that share a song, a recording or a mapper, refuses to write parameters if any of them lands on both sides of the split, matches replays to charts by MD5, and reports 4K and multi-K results separately. Without real data those sections say "not available".
- **Replays load from the command line.** `maniamap feel --osr` and the training script ignored every replay when run under Node because the LZMA decoder did not load there. They now decode, and a replay that cannot be used says why.
- **Spectrogram in the Compose Workbench.** A Strict audio preview now shows the song's spectrogram, synced to playback. Brightness is level and colour is where the energy sits in the stereo field. The detected sounds are drawn at their pitch, and collisions are marked. A strip below plots each sound's stereo position against the lane boundaries. You can view the whole scope or follow the playhead, hover for time, frequency, level and pan, and click to seek.
- **Collision auditioning.** Step through a preview's collisions and play the blocked sound, the note blocking it, both in turn, or the mix around them with onset ticks. Each sound can be band-isolated to its measured partials. You can mark each collision as an independent onset, an artifact or unsure, and export the verdicts as JSON. The verdicts are only for diagnosis: they never feed generation or training.
- **Playable draft fork.** From a Strict audio preview, fork a separate, non-strict draft that is easier to play. Same-lane jacks closer than a set minimum move to a free neighbouring lane or are left out. Holds that release too close to the next note are shortened. Collided sounds can optionally be placed in a free lane. Every change is listed. Compare the draft with Strict, apply it, or save it as a new difficulty. Strict output and its trace are never changed.
- **Strict audio mode holds beating sounds.** A bass or unison whose layers are a few Hz apart swells and fades several times a second. Each fade used to end the hold and start a new note in the same lane. These fades are now recognised by their slow, even shape and the sound is held through them, while a real second strike of the same note still starts a new note. Short metallic attack partials of a struck note no longer appear as a separate note.
- **Instrument-based charting** in Compose → Generate and `automap --engine sound --instruments`. The Generate screen uses the same analysis when local separation is installed.
- **Compose Workbench** brings separation, stem listening, instrument analysis, and preview into one panel alongside the chart. The mixer can exclude individual stems from analysis. Preview markers let you listen to dense sections and suspected pitch jumps.
- **Cleaner instrument charts** keep sustained pitch changes at their original times, reject brief register flips, and cap dense bursts without moving detected attacks.
- **Ranked lane placement** learns 4K and 7K arrangements from human charts and keeps the sound-derived notes and direction. Compare both layouts in Compose, where the preview also marks audible changes in timbre.
- **Strict audio mode** in Compose → Generate. Every detected sound becomes a note at its own millisecond, with holds at their measured length, in the lane of the sound's stereo position (its own left/right energy, equal-power pan law). There is no grid, no thinning to a star target and no patterns. Centred and mono sounds follow a stated rule. A sound that would land in a lane that is still held is not moved and does not shorten the hold: it appears on a new **Collisions** track in the preview, where you can listen to it.
- **Stereo stems.** Loaded stems and separated parts keep both channels for analysis instead of being decoded to mono.
- **Six-part separation** in Sources, with stem playback, instrument regions, lead and counter-melody analysis, and a tension curve on the song bar.

## 1.9.1 — 2026-12-01

### AI
- **The AI mapper no longer waits for the internet.** Once its model is downloaded, every run used to ask Hugging Face whether the model had changed. On a slow or missing connection that stalled each run on retries ("Retrying in 2s [Retry 2/5]"). Now it runs from the cached model without going online, and goes online only if a file it needs is not cached yet.

## 1.9.0 — 2026-12-01

### Generate
- **Sound-driven** engine, for music that does not fit the usual mould: odd meters, free rhythm, sudden changes, noise, dense electronic textures.
  - **Notes are the song's own sounds**, at their own times to the millisecond, with no beat grid and no pattern templates. Sounds are found in four frequency bands every 0.5 ms; on synthetic irregular sounds the median timing error is about 1 ms.
  - **Lanes follow the sound** (Sound Direction): up in pitch or brightness moves right, down moves left, and the same sound stays in its lane. Layered sounds become chords, and lasting sounds become holds as long as they last.
  - **Playability is a correction, not the plan.** It uses limits measured on ranked charts for every key count from 1K to 18K.
  - **The song decides the ceiling.** When its sounds cannot reach the stars you asked for, the chart says so instead of inventing notes.
  - On the Generate screen, in the editor's Compose tab, and as `automap --engine sound`.

### Editor
- **Three workspaces, after osu!stable:**
  - **Compose:**
    - the waveform inside the lanes;
    - a song bar with named sections you can move, split, join and rename, and the parts playing in each;
    - Sound Priority marks (suggested where the music asks for attention, with a focus: drums, voice or melody);
    - a right-hand panel with Stems (mute, solo, volume), Patterns (Pattern Size and candidates to compare), Feel (hand load, gaps, lane moves) and Generate (sound-driven regeneration of a bar, phrase or section, with the attack, timbre and voice weights).
  - **Timing & SV:** scroll speed at the cursor, ramps, removal, and the speed curve on the overview.
  - **Design & Replay:** background image, playtests judged like osu!mania, `.osr` replay import, and hit-error heatmaps you can compare.
- `data-fetch --sets ID,… --complex-timing` fetches charts with irregular timing for study.

## 1.8.0 — 2026-12-01

Measured on 14 held-out songs with their true vocal stems, the voice regions agree with clear singing on 93% of 20 ms frames, and a line's start is a median 20 ms off (71% within 100 ms). Separation is not exact, so check the edges that matter by ear with *Listen to: the voice only*.

### Editor
- **Separate voice and background** (Editor > Sources). maniamap can now split the song into the human voice and everything else, on your computer, with Demucs:
  - **Two exact halves.** The background is the song minus the voice, so the two add up to the song exactly.
  - **Regions for both.** The voice gets regions where it sings and the background where it plays, each with its edge uncertainty and a confidence. They are labelled as separated, and the stem's faint leakage is not taken as singing.
  - **Listen to the voice only** or **the background only** from the same position, to check an edge by ear. Chart, analysis and export keep the song.
  - **Save the stems** as FLAC files.
  - **Set it up once** from the panel or with `maniamap setup separation` (about 1.3 GB). After that it works offline and nothing is uploaded. It takes about half the song's length on a CPU and seconds on an NVIDIA GPU.
  - On the command line, `maniamap separate song.mp3` writes `vocals.flac` and `background.flac`; `--parts all` also writes drums, bass and other.

## 1.7.0 — 2026-12-01

### Editor
- **Instruments and vocals** (Editor > Sources): where each part starts and stops, to review and correct.
  - **Load stems** (vocals.wav, drums.wav…) for the most reliable regions. Edges are within a few tens of ms, each with its uncertainty, and a stem that starts late is lined up with the song when the offset is clear.
  - **Load MIDI** for one part per track or channel.
  - **Estimate from the mix** gives drums, bass and "melody or vocals" at the scale of sections. These estimates are low confidence and marked as such, and the mix alone does not say which part is a voice.
  - Every region shows how sure it is and where it came from. Accept findings into your own annotations, then:
    - set an edge to the playback position, rename, approve, delete, or add a region by hand;
    - use a region as the auto-map range.
  - Findings, your annotations and the chart's notes are separate: none of this changes the chart.
  - Regions are drawn on the overview, kept with the chart and saved in the exported `.osz`.

## 1.6.0 — 2026-12-01

### Windows
- **maniamap runs on Windows 10 and 11.** Download `maniamap-<version>-windows.zip` from the releases, unzip it and double-click `install.cmd`: it installs for your user (no administrator rights), adds maniamap to the Start menu and the `maniamap` command to your PATH. The app, the editor, Quick rules, the command line, `maniamap update` and the AI engines' setup (PowerShell versions of the setup scripts, with CUDA PyTorch when there is an NVIDIA GPU) all work as on Linux. Data goes to `%LOCALAPPDATA%\maniamap`, settings to `%APPDATA%\maniamap`. Under WSL, use the Windows version.

### Look
- **A new look for the whole app**: warm paper, plum ink and sakura, lavender and periwinkle keylines, with a strawberry Generate button. The song import and chart settings sit in a visual-novel-style dialogue box with name tags; keys, difficulty tiers and styles are stamps; sections have ribbon labels. The playfield, previews and style thumbnails stay dark and calm for long editing. Follows the system's light or dark setting. Fonts (M PLUS Rounded 1c, IBM Plex Sans) are bundled, so nothing is loaded from the internet.
- **Ranked data for 5K and 8K–18K.** 1,470 ranked and loved charts of those key counts were measured. The pattern-mix panel now starts from the ranked mix of 5K, 8K, 9K, 10K and 12K themselves (it borrowed 4K/6K/7K's), and 5K sizes its chords like ranked 5K charts (on held-out 5K songs chord sizes and the pattern mix came closer to the ranked charts at the same star accuracy). For 8K–10K their own chord sizes cost rhythm accuracy, so they keep sizing chords like ranked 7K.
- **Every key count from 1K to 18K** is a key on the Generate screen (11K, 13K, 15K and 17K were missing), with a line saying what the generator knows about it: ranked charts of that key count where there are some (4K style; 4K, 6K and 7K shape mixes; 7K chord sizes), what it borrows otherwise (8K and up: chords sized like ranked 7K), and which hand takes the middle column of odd key counts. All 18 generate valid charts with Quick rules, and from 3K up hit a 4★ target within 0.1★ on a test song.
- **Your own artwork** on the Generate screen: drop or choose a picture (PNG, JPG, WebP) and it fills the right half of the landing screen, with framing presets (left, center, right, face top). It is kept in this browser only and never uploaded; *Remove artwork* deletes it. A small round crop of it appears beside the result and next to tap tempo in the editor. maniamap ships no character art.

### Editor
- **Recurring phrases** (Editor > Phrases). *Find repeats* lists the passages of 4 bars or more that the music repeats, on the chart's own bars (tempo and meter changes followed): the first occurrence and each repeat, marked *same*, *changed* (the bars that differ are named) or *partial*, and shown on the overview strip. Approve or dismiss a repeat (this changes nothing in the chart), click it to jump there, or **Copy A here**: the first passage's notes are copied onto the repeat beat by beat (so a repeat at another tempo lands on its own grid), optionally mirrored, keeping the notes already there unless you choose otherwise, and without touching holds that cross into it. On a changed repeat the bars that sound different are left for you by default, and *add notes for sounds the repeat adds* puts a note on each sound the repeat has that the first passage does not (extra percussion, a fill). One step you can undo. Approve and dismiss marks are kept with the chart and travel in the exported `.osz`.
- **Half or double tempo.** Each detected red line in the timing proposal can be switched to ½× or 2× its BPM before applying; *also fits* marks lines where the audio supports both readings.
- **Meter and bar starts by ear.** The timing proposal now also says, for each red line, which meter (3/4 or 4/4) and which first downbeat the audio suggests, and how many of the song's strong hits land on the grid now and with the proposal. *Meter* chooses what applying does: keep the chart's meter (default), use the suggested meter and start the bars on the suggested downbeat (only the first red line moves, by whole beats, so the grid itself stays), or set 4/4. On ranked songs the suggested bar start matches the mapper's in 80% of sections (25% by chance); 3/4 is suggested only when it clearly fits better.
- **Check the grid against the audio** (Timing): lists the parts of the song where the red lines do not fit, with what it most likely means (the music a steady number of ms early or late, the beat moving against the grid, too few hits on the grid, mostly triplets). Click a part to jump there. Changes nothing.
- The grid check also lists **meter changes**: parts whose bars sound like another meter than the red line says ("bars of 3 here; the red line says 4/4"), with a fix that adds red lines in that meter at the same BPM. On training songs it found about half of the ranked meter changes and flagged 1 in 20 steady songs.
- **Propose a fix** for a listed part measures that part's own tempo and beat and shows the red lines that would fit it in the review table, to apply or cancel. This also works on clips under a minute, where detection keeps one BPM.
- **Detected timing is a proposal you review.** *Timing → Detect timing from audio…* now finds tempo changes (it used one BPM) and lists the detected red lines against the chart's own as same / change / add / remove. Nothing changes until *Apply timing*, which is one undoable step that replaces the red lines only: notes and SV lines stay where they are, and the chart's meter, samples and kiai are kept unless you choose 4/4. *Cancel* leaves the chart as it was. A proposal for other audio, another chart or older red lines cannot be applied.
- **Auto-map across tempo changes.** *Use the chart's timing* now passes every red line to Quick rules (it passed the first one only), for presets and target stars, so a range across a tempo change gets notes on each side's own grid. With the option off, a whole-song result's red lines replace the chart's but the SV lines stay (they were dropped).
- **Range auto-map stays inside the range.** It no longer runs a chart-wide overlap cleanup (which could delete unrelated notes elsewhere) and never replaces the chart's timing. Notes outside the range and holds crossing its edges stay; new notes that would collide with them are left out or, for holds, shortened; the status line says how many.

## 1.5.1 — 2026-11-30

### Generate
- **7K streams move like a ranked mapper's.** Quick rules' streams and jumpstreams jumped across the lanes and switched hands on almost every row (lane movement 0.35 of the lane range between rows, hand switches on 78% of one-hand rows; ranked 7K charts 0.27 and 60%). They now prefer columns near the previous row, switch hands after two one-hand rows and keep chords to two notes per hand. On 60 held-out 7K songs the charts' shapes came closer to the ranked charts (30 songs closer, 10 further), the star target is hit more closely (error 0.029 → 0.025) and rhythm and pattern mix are unchanged; charts stay cleaner than the ranked ones. 4K and 6K are unchanged (no gain there), and so is stereo sound direction, where the lanes follow the sound's position.

## 1.5.0 — 2026-11-30

### Generate
- **Pattern mix**: choose how much of the chart should be stream, chordstream, roll, chord stair, trill, jumptrill, split trill, bracket, anchor and chordjack (Generate → Pattern mix; `automap --mix stream=20,jumptrill=30,...` or `--mix ranked`). The sliders start at what ranked charts of that key count and difficulty use (marked on each slider). Quick rules generates, measures the chart's shapes and corrects until they match, then shows target against result. With the AI engine a mix is sent as the closest style tags, which the model follows only loosely.
- **Shapes & movement** on the result screen: the shares of each shape and how the chart moves (lane movement, direction changes, both-hand rows, hand alternation, adjacent and symmetric chords, jacks, column balance, repeated shapes, grace notes, snaps). The old pattern list named most 7K passages only by chord density ("light / dense chordstream"); this looks at how the chords are laid out.
- **Key layouts** (Generate → Advanced → Key layout; `--layout`): odd key counts can give the middle column to the left or right hand; 8K can be N+1 with a scratch lane in column 1 (sparse notes on strong low hits, saved with SpecialStyle 1); even key counts from 8K can be co-op, one half-width chart per player at the chosen stars, with each player's stars on the result.
- With a pattern mix the generator plays its figures as real figures: a jumptrill or split trill plays its whole chord on every row, chord stairs move by their own width, anchors keep the rows between clear. Before, rows only borrowed a figure's columns at whatever size the rhythm asked for, so 7K jumptrills and brackets were not recognisable. Jumptrills keep at most 2 notes per hand, so a fast alternation never overloads one hand: 7K charts made with the ranked mix stay cleaner than the ranked charts of the same songs (dirt 83 vs 102).

## 1.4.0 — 2026-11-29

### Generate
- **Wide key counts play the music's rhythm.** In ranked charts the number of rows per second at a given star rating barely depends on the key count (3.5–4.5★: 6.1–6.7 rows/s from 5K to 12K, 1.6–1.9 notes per row; 27,180 charts surveyed). Quick rules let chords grow with the key count, so at 4★ 10K played 3.4 rows/s at 2.5 notes per row and 18K 1.6 at 4. From 8K up, chords are now sized like ranked 7K charts: 10K 4.9 rows/s at 1.9 notes per row, 18K 4.3 at 1.9, with high targets still reached cleanly. 4K–7K are unchanged.
- **No forced fast jacks in 2K.** Rows closer together than the jack limit can no longer use more notes than there are columns; the biggest chord in the window shrinks. 2K at 4★ had 37 jacks under 120 ms, now 6 (under long notes). 3K and up are unchanged (7K held-out: no measurable difference).
- **AI 7K below 5.5★ asks the model for a little more.** The model mapped about 0.8★ easier than asked there, and the difficulty fit then added a third of the notes by rule. A smaller difficulty boost than first tried (0.4 instead of 0.85, which overshot by 0.7★) brings the model's own output to −0.07★ of the target on 6 held-out sections, with the same rhythm match.

- **New option: Chords follow the song's energy** (Generate → Advanced; `automap --energy-chords`; Quick rules, auto style, 7K and 8K+). Ranked mappers keep calm parts sparse (mostly single notes, one hand) and open up at the climax; the generator sized chords by how strong each sound is across the whole song, which put big chords on the few rows of calm parts. With the option, chords are sized per energy group of the music from ranked 7K maps (298 training songs). On 40 held-out 7K songs at 5★+ the chart's character is the closest to ranked maps of everything tried (distance 0.087 → 0.073), and isolated rows drop from 3.7 to 2.5 notes; the timing matches ranked maps a little less (rhythm match 0.817 → 0.803 on 60 songs), which is why it is off by default.

### Command line
- A flag without a value written just before `-o` (`--energy-chords -o out.osu`, `--allow-jacks -o ...`) took `-o` as its value: the flag was ignored and the chart went to the default file name. It is now read as a flag.

### Research (benchmarks and notes only)
- `docs/research.md`: emotion-driven chords (learned per energy group: closest to ranked character, but costs rhythm match, not shipped), column choice vs rhythm (the rhythm is too uniform; the audio features do not locate bursts), percussive separation (first signal on bursts), the 1K–18K census and osu! format notes.
- New benchmarks: `character-bench`, `chord-gap-bench`, `recolumn-bench`, `rhythm-class-auc`, `percussive-auc`, `keycount-survey`, `chord-targets-energy`, `grid-targets`.

## 1.3.4 — 2026-11-29

### Generate
- **Precise pattern list** on the result screen: under the pattern-mix bar, every pattern type in the chart is listed by its precise name (light / dense chordstream, brackets, chord roll, double stream, jumptrill, split trill, minitrill, roll, chordjack, LN coordination, ...) with its share of time and notes, the skill group it counts toward, its most used snap ("1/2 @ 174"), number of sections, longest stretch, peak NPS, and what stands out (anchors, minijacks, jacks in a row, one- or two-handed trills, mixed snaps). Hover for what the pattern is. The timeline under the difficulty graph uses the same colours. Before, 7K charts showed little more than "Chordstream 80%".
- **Style tags for the AI**, like Mapperatorinator's descriptors: on the Generate screen (AI engine), all 33 mania descriptors the model knows, grouped as rice patterns, skillsets, streams, tech, long-note patterns (coordination, release, density, inverse, mixed), hybrid, scroll speed, expression and other. Click a tag once to ask for it, twice to avoid it (sent as negative descriptors), a third time to clear it; each has a short explanation on hover, and the choice is remembered. Asking for a long-note or hybrid tag raises the long-note amount the model is given, and an SV tag turns scroll-speed changes on. The result then shows whether each asked-for tag is found in the chart.

## 1.3.3 — 2026-11-29

### Audio
- **Fewer harmful tempo errors.** A doubled or halved BPM still puts notes on the right times, but a 3:2 one does not. Tempo detection now first picks the octave family with a model trained to treat octaves as equal (1,378 ranked songs), then the BPM within it. On 617 held-out songs, tempo errors other than an octave fell from 11 to 6; on the 360-song audio benchmark the 3:2 errors went from 3 to 0 and exact BPMs from 321 to 323, with the beat offsets unchanged.

### Benchmarks
- `generator-bench --detect` generates with the detected tempo, as the app does: on held-out songs that costs about 0.01 of rhythm match against the ranked timing (an octave error costs nothing; a wrong tempo costs a lot but is rare). `--multi` tests songs with tempo changes.

## 1.3.2 — 2026-11-28

### Generate
- **Songs with tempo changes**: Quick rules used the first tempo for the whole song when choosing styles per measure, sizing chords in streams and placing patterns, so everything after a tempo change was judged at the wrong speed. Measures now follow each red line and those rules use the tempo where the notes are. On 160 held-out songs with tempo changes (4K/7K, normal and 6★+), star error, chord sizes and rhythm improved in every group (for example 4K rhythm match 0.755 → 0.774, 7K 6★+ 0.767 → 0.780). Songs with one tempo are unchanged.

## 1.3.1 — 2026-11-28

### Generate
- **6K long notes: fewer, longer holds.** At the same Long notes setting, 6K places about 40% as many long notes and lets them hold a little longer, the way ranked 6K rice maps use them; the many short holds before made the star search drop rows. On held-out 6K songs the rhythm match rose from 0.765 to 0.779 (20 songs better, 6 worse) at about the same pattern mix (14 better, 11 worse). 4K and 7K are unchanged.
- **Cleaner 7K AI charts**: fast jacks inside streams (rows of one or two notes) move to a free column; jacked chords, which are chordjack, stay. On held-out hard 7K AI sections, fast jacks fell from 14.4 to 11.0 per 1000 notes (ranked maps 2.8) at the same pattern mix and rhythm. 4K and 6K AI charts already have fewer fast jacks than ranked maps and are left as they are.

## 1.3.0 — 2026-11-28

### Generate
- **4K pattern choice retrained** on about 3,000 ranked songs: auto style picks streams, jumpstream and chordjack closer to the ranked maps. Measured at the app's defaults on held-out songs: pattern-mix distance 0.447 → 0.432 around 5★ and 0.555 → 0.497 around 7★, where rhythm match also rose (0.706 → 0.725). 6K and 7K keep their previous model, which the retrained one did not beat.
- **7K chord sizes like ranked maps**: auto style sizes each chord through the chord-size mix ranked 7K maps use at that star rating (learned from about 2,000 training songs), instead of a fixed curve that made too many single notes and too many 5–6 note chords. On held-out 7K songs the chord-size distance to the ranked maps fell from 0.244 to 0.155 at 6★+ (54 songs better, 6 worse) and from 0.224 to 0.161 around 6★, with rhythm match 0.804 → 0.809 and pattern mix 0.274 → 0.253 at 6★+, and less dirt. 4K and 6K were not better with it and are unchanged.

### Benchmarks
- The generator benchmark now measures what the app makes by default: auto style (`--style auto`) and the default long-note amount (`--ln 0.25`). With them, the long-note share of generated charts matches ranked rice maps (4K 0.09 vs 0.10, 6K 0.13 vs 0.14, 7K 0.13 vs 0.15).
- Checked and left as they were: the long-note default (0.25), the speed-or-chordjack decision at 6★+ (agrees with the ranked map on 70% of 4K and 92–99% of 7K songs), and 4K speed mode's jack limit.

## 1.2.0 — 2026-11-28

### Generate
- **Rhythm model trained on 3× the data**, with the sounds around each grid tick and a small hidden layer: it picks the ranked map's note positions more often (held-out 0.845 → 0.862 on 781 4K/6K/7K maps). Quick rules charts follow ranked rhythm a little better in every key count (rhythm F1 4K +0.003, 6K +0.010, 7K +0.005; more songs improved than got worse).

## 1.1.0 — 2026-11-27

### Audio
- More precise note timing: sound peaks are located between analysis frames. On 40 held-out ranked songs the timing error went from 3.7 to 2.8 ms.
- **Music energy curve** (the song's intensity / emotion per measure), learned from 451 ranked 4K/6K/7K maps: loudness, onset rate and strength, spectral flux, bass/mid/treble, brightness, noisiness, and the change against the previous and next measures. It follows where ranked maps get dense better than loudness alone: 7K 0.63 → 0.69, 6K 0.63 → 0.66, 4K 0.55 → 0.65, 6+★ 0.70 → 0.75 (held-out correlation).
- 6K and 7K charts follow the energy curve (7K density shape 0.51 → 0.55 against ranked maps, 7K 6+★ 0.61 → 0.65); 4K keeps loudness, where the curve did not help the generated charts.

### Generate
- Quick rules makes several charts and keeps the best one by a quality score (star accuracy, notes on sounds, density following the energy curve, loud measures filled, cleanliness): about half the star error. `--candidates N` (default 3).
- **AI: Best of N** (Generate → Best of, or `maniamap ai --candidates N`): the model runs N times and the chart with the best quality score is kept. The AI's charts differ a lot between seeds, most of all in 4K: on hard held-out 4K songs best of 3 moved the pattern mix much closer to the ranked map (distance 0.46 → 0.33) and improved rhythm (F1 0.933 → 0.948); on hard 7K it cut fast jacks (14.4 → 11.7), on mid 7K it improved rhythm a little (0.912 → 0.920); on hard 6K rhythm and pattern mix improved but the kept charts had more fast jacks (4 test songs). Measured on the delivered charts, after the star adjustment. N times slower, so it is off by default.

## 1.0.0 — 2026-11-26

The first release: an osu!mania map generator and editor for any key count (1K–18K) that runs on your computer.

### Generate
- **AI mapper** (Mapperatorinator V32, the osu!mania model trained on ranked maps) is the default engine, with a reference-mapper style, a model choice (V32 / V32-mini) and optional style add-ons (LoRA). 7K uses plain V32, the setup that matched ranked 6–10★ maps best.
- **Set up the AI from the app**: one button installs it (about 2 GB, no terminal needed); `maniamap setup ai` does the same from a terminal. The Python manager it needs is downloaded automatically if missing.
- **MuG Diffusion** (4K, optional, non-commercial weights) and a **Quick rules** engine for instant drafts.
- **Difficulty first**: pick the stars (Star Rating Rebirth, up to ~11★ osu!) and every engine's result is adjusted to them cleanly; the adjustment keeps the song's loud parts dense and its quiet parts light.
- **Styles** for Quick rules: auto, balanced, stream, jumpstream, chordjack, tech, LN; learned rhythm, style and long-note models trained on ranked maps; contrast that follows the song's loudness; optional sound direction (stereo position → hand).
- Full difficulty spreads, variations and mapset `.osz` export; pattern mix, difficulty graph and a clean check for every result.

### Audio
- Notes are placed where mappers place them: 25 ms earlier than the detected sound peak (measured on ranked maps).
- Learned tempo and beat-phase models: on held-out ranked songs a usable beat grid (right BPM, within 25 ms) went from 13% to 73% of songs; ⅔-tempo errors are gone.
- Tempo changes are detected and become red lines.
- No more empty seconds in AI maps of dense songs (the AI's inference window was re-tuned).

### Edit and tools
- Editor for any key count with live mapping, timing tools, pattern analysis and checks.
- Command-line tools: `automap`, `ai`, `adjust`, `convert` (clean key conversion), `ln`, `rate`, `patterns`, `sr`, `info`, LoRA training (`lora-dataset`, `lora-train`, `lora-notebook`, `lora-import`).

### App
- The AI runs as fast in the app as on the command line: it leaves one CPU core free for the browser (with one core busy, 15 s of audio took 392 s with all threads and 89 s with one left free), and the page stops drawing while a chart is generated (busy: 1.2 cores → 0.2; idle: 0.5 → 0.1). A 45 s clip that took over 27 minutes in the app now takes under 3.
- The AI setup can be stopped and started again (it continues where it stopped); while a large download prints nothing the panel says it is still working, and Cancel asks first.
- A stopped or failed AI setup no longer counts as installed (the setup writes a marker as its last step), and when the AI stops, the message says why in one line and what to do (e.g. a missing package: run the setup again).
- Engine folders are remembered (`~/.config/maniamap/config.json`): an AI installed in a folder of your choice is also found when maniamap starts from the applications menu.
- Desktop entry without a terminal window, with an icon; a second launch reopens the running app; **Quit** in the app bar.
- `maniamap doctor` checks everything and says how to fix what is missing; `maniamap update` updates a git checkout or a release package.
