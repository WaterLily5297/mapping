# Related work

Models and projects relevant to maniamap, with their licences and how (or whether) maniamap uses
them. Licence details for anything bundled or installed are in
[THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Generation models for osu!mania (November 2026)

| Model | Keys | Weights | Licence | In maniamap |
|---|---|---|---|---|
| [Mapperatorinator V32](https://huggingface.co/OliBomby/Mapperatorinator-v32) (OliBomby) | 1K–18K | `gamemode=3` mania model, 866 MB | MIT | default AI engine |
| [Mapperatorinator V32-mini](https://huggingface.co/OliBomby/Mapperatorinator-v32-mini) | 1K–18K | `gamemode=3`, 223 MB | MIT | `--model mini` / *Model* select: 4× smaller, faster on a CPU |
| Mapperatorinator V30, V31 | all modes in one model | 860–880 MB | MIT | older; not wired in |
| Community V32 LoRAs (chalcar, tiller4431, fourmansyah, OliBomby …) | — | all `gamemode=0` (osu!standard) | various | not usable for mania; train your own with `lora-train` |
| [MuG Diffusion](https://github.com/Keytoyze/Mug-Diffusion) | 4K | in a Windows bundle (Google Drive / hiosu) | code MIT, weights non-commercial | optional engine (`scripts/setup-mug-diffusion.sh`, `maniamap mug`); controls stars, LN ratio and Etterna pattern types |
| [AutoOsu](https://github.com/issyun/AutoOsu) (CRNN, ISMIR 2023 LBD) | 4K | in the repo, ~40 MB | none stated | not wired in (no licence) |
| [GOCT](https://arxiv.org/abs/2311.13687) (beat-aligned spectrogram-to-sequence Transformer, 14,648 4K charts) | 4K | linked from the project site | — | not wired in |
| [BeatLearning](https://github.com/sedthh/BeatLearning) | osu!standard only | HF | — | no mania |

Research for 4K also includes *Time-based Chart Partitioning* (AIIDE 2025) and *Mania Archetype*; DDC / GenéLive! (StepMania, Love Live!) and TaikoNation (Taiko) target other games.

## Related tools and projects

| Project | Why it's useful here |
|---|---|
| [ppy/osu](https://github.com/ppy/osu) (C#, MIT) | The reference: the osu!lazer mania editor, the beatmap decoder, the key-conversion rules (`ManiaBeatmapConverter`) and the star rating |
| [OliBomby/Mapperatorinator](https://github.com/OliBomby/Mapperatorinator) (Python, MIT) | An AI mapper (spectrogram → transformer) for all modes, including mania; integrated as the V32 engine |
| [kotritrona/osumapper](https://github.com/kotritrona/osumapper) (Python, Apache-2.0) | An older deep-learning mapper with a mania mode. Good for its rhythm-prediction ideas |
| [OliBomby/Mapping_Tools](https://github.com/OliBomby/Mapping_Tools) (C#, MIT) | The best-known collection of mapping helper tools. Good UX ideas for tools |
| [Eve-ning/reamber](https://github.com/Eve-ning/reamber) | An osu!mania mapping toolkit (multi-game conversion, SV tools, pattern analysis) |
| [sheepexx/cascade](https://github.com/sheepexx/cascade) (TypeScript) | A web/desktop VSRG editor. Compare its editor UX with this one |
| [krrcream/krrcream-Toolkit](https://github.com/krrcream/krrcream-Toolkit) (C#) | An "AnyKeys" converter and LN transformer, close to this project's tools |
| [kionell/osu-parsers](https://github.com/kionell/osu-parsers) (TypeScript, MIT) | A full osu! file decoder/encoder ported from lazer. Swap it in if you need storyboards or other modes |
| [LeoBlackMT/osumania_map_analyser](https://github.com/LeoBlackMT/osumania_map_analyser) (MIT) | Difficulty estimation and an RC/LN pattern finder (coordination, shield, release, density) |
| [Kominaru/columnist](https://github.com/Kominaru/columnist) (Apache-2.0, weights CC BY 4.0) | A 4K foundation model and boosted-statistics tagger trained on osu! user tags and mappool slots. Its rules are ported in `chartStats.ts` |
| [YAVSRG/YAVSRG](https://github.com/YAVSRG/YAVSRG) (MIT) | Interlude's pattern finder and categories (`prelude/src/Calculator/Patterns`) |
| [etternagame/etterna](https://github.com/etternagame/etterna) | MinaCalc: hand-based pattern mods (one-hand trills, minijacks, flams, running man) |
| [izicoder/automapper](https://github.com/izicoder/automapper) (TypeScript) | StepMania → osu!mania with 1K–18K automapping |

Check each project's license before copying code. This project is MIT.
