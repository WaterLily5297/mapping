# Third-party notices

## Columnist / osu-patterns (Apache License 2.0)

`src/analysis/chartStats.ts` is a TypeScript re-implementation (port) of the chart
statistics and the hand-written rules for osu! user tags, tournament slots and categories
from **Columnist / osu-patterns** by Kominaru — https://github.com/Kominaru/columnist
(files `osu_patterns/mania.py`, `mania_tags.py`, `slots.py`, `categories.py`).

Copyright (c) Kominaru. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Changes: ported from Python/numpy to
TypeScript, generalised to any key count, subset of the statistics, learned heads not included.
Columnist's model weights and labels are CC BY 4.0 and are not included here.

## MuG Diffusion (code MIT, weights non-commercial) — external tool, not bundled

`maniamap mug`, `automap --engine mug` and the Generate screen's MuG engine run **MuG Diffusion** by
Keytoyze and contributors (https://github.com/Keytoyze/Mug-Diffusion, MIT licence for the code).
It is installed separately by `scripts/setup-mug-diffusion.sh`, which clones the repository and
downloads the model weights from the official bundle; no code or weights are included in maniamap.
The **model weights and the charts they create are non-commercial** (MuG Diffusion README,
"Credits"); generated charts keep the `AIMode: MuG Diffusion vX` line, as the authors ask.
`scripts/mug/mug_generate.py` reproduces the generation steps of MuG Diffusion's `webui.py`
(MIT) without its web UI.

## Personal Jade - All Modes osu! skin (MIT) — bundled

The note images in `src/ui/skin/personal-jade/` (`note1.png`, `note2.png`, `noteS.png`,
`noteL.png`) are unchanged files from the osu! skin **Personal Jade - All Modes** by LN_Yonya, the
maintainer of this project, included with the author's permission under the project's MIT licence.
`src/ui/noteskin.ts` uses them to draw notes in the result preview and the editor, following the
skin's `skin.ini` column layout and note height. The rest of the skin is not included.

## LZMA-JS (MIT) — bundled

Design & Replay reads osu! replay files (.osr), whose key data is LZMA-compressed, with the decoder
of **LZMA-JS** by Nathan Rugg (https://github.com/LZMA-JS/LZMA-JS, MIT licence), bundled into the app.

## Demucs (MIT) — external tool, not bundled

*Editor > Sources > Separate voice and background* and `maniamap separate` run **Demucs** by
Alexandre Défossez and Meta (https://github.com/facebookresearch/demucs, MIT licence), installed
separately by `scripts/setup-separation.sh` (or `.ps1`) into its own Python environment. The
`htdemucs_ft` and six-part `htdemucs_6s` weights are downloaded from the authors' Hugging Face
repositories (https://huggingface.co/adefossez/HTDemucs-ft and
https://huggingface.co/adefossez/HTDemucs-6s). They are published with Demucs and carry no separate
licence of their own. No code or weights are included in maniamap.
`scripts/sep/separate.py` calls Demucs' own `apply_model`; separation runs on your computer and
nothing is uploaded.

## Mapperatorinator (MIT) — external tool, not bundled

`maniamap ai` and the editor's AI engine run **Mapperatorinator** by OliBomby
(https://github.com/OliBomby/Mapperatorinator, MIT licence; model weights
https://huggingface.co/OliBomby/Mapperatorinator-v32, MIT). It is installed separately by
`scripts/setup-mapperatorinator.sh` and called as a separate program; no code or weights
are included in maniamap. The style-tag list in `src/ai/descriptors.ts` was read from the
model's tokenizer.

## Star Rating Rebirth — algorithm, no code copied

`src/analysis/difficulty.ts` implements the difficulty algorithm described in
"Star Rating Rebirth: A VSRG Difficulty-Rating Framework (Feb 2025 Update)" by [Crz]sunnyxxy
(https://github.com/sunnyxxy/Star-Rating-Rebirth). It was written from the paper; the
reference program was only run to compare results. The rule for 11K–18K cross-column weights
and the Rebirth → osu! star estimate are maniamap's own.

## project-riz/osu-beatmaps — dataset, not bundled

`maniamap data-fetch` downloads from https://huggingface.co/datasets/project-riz/osu-beatmaps.
No data is included in maniamap. The beatmaps and audio belong to their mappers and artists and
are covered by the osu! Terms of Service (https://osu.ppy.sh/legal/Terms); use them for personal
research only and do not redistribute them.

## Research sources (no code copied)

The pattern vocabulary and detection rules in `src/analysis/patterns.ts` were written
after reading, but do not copy code from:

- osu! wiki — Beatmap/Pattern/osu!mania and Beatmap tags (https://github.com/ppy/osu-wiki, CC BY-NC 4.0 text)
- Etterna MinaCalc pattern mods (https://github.com/etternagame/etterna)
- Interlude / YAVSRG pattern finder (https://github.com/YAVSRG/YAVSRG, MIT)
- ManiaMapAnalyser (https://github.com/LeoBlackMT/osumania_map_analyser, MIT)
- krrcream-Toolkit (https://github.com/krrcream/krrcream-Toolkit): the idea of an "any keys"
  converter and an LN transformer with short/long ratio settings; maniamap's converters are
  a separate design (order-keeping mappings, dirt metrics)

## Fonts: Barlow Condensed, JetBrains Mono and IBM Plex Sans (SIL Open Font License 1.1)

The app bundles the Latin subsets of **Barlow Condensed** (Copyright 2017 The Barlow Project
Authors), **JetBrains Mono** (Copyright 2020 The JetBrains Mono Project Authors) and
**IBM Plex Sans** (Copyright © 2017 IBM Corp.), via the `@fontsource` packages.
All three are licensed under the SIL Open Font License, Version 1.1 (https://openfontlicense.org).
