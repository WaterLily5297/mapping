# maniamap — technical guide

How maniamap works inside, with the measurements behind every default: engines, audio analysis, models, benchmarks and all command-line tools. For installing and using it, see the [README](../README.md).

An osu!mania map generator and editor for **any key count (1K–18K)**. Drop a song, pick the keys, set the star rating **before** generating, choose a style, and get a clean, playable chart in seconds. Preview it, export a whole mapset as `.osz`, or polish it in the built-in editor.

![The Generate screen: a 7K Jumpstream chart generated at a 4-star target, with live preview, difficulty graph, pattern mix and clean check](generate.png)

| Part | What it does |
|---|---|
| **Generate** (browser) | Song → keys, target ★, style → chart. Tempo detection with ×2/÷2, six styles with live pattern previews, star slider in osu!'s difficulty colours, falling-notes preview synced to the music, difficulty-over-time graph, pattern mix and clean check, variations, **full difficulty spreads** (Easy → your target) exported as one mapset `.osz`. Built-in engine or the Mapperatorinator AI |
| **Editor** (browser) | Vertical-scroll chart editor with audio playback, snap grid (1/1–1/16), notes and long notes, select/move/copy/paste, mirror, undo/redo, waveform, density overview, hit ticks, playback rate, live mapping with the keyboard, timing points (BPM/SV), tap BPM, open/export `.osu` and `.osz` |
| **Toolkit** | Clean key conversion N→M (1K–18K) and a clean LN converter (light / hybrid / full / inverse), each with a "dirt" check. Also mirror, shuffle columns, randomize, full LN, inverse LN, LN→rice, quantize, remove overlaps, rate change, stats and problem check (unsnapped notes, overlaps, stacked notes) |
| **Difficulty** | Star rating for any key count with **Star Rating Rebirth** (the 2025 "Sunny" rework), plus an estimate of the current in-game osu! value. You **set the target ★ before generating**: the auto-mapper searches its settings until the chart lands there, and `adjust` brings any map (also AI output) to a target ★ by cleanly removing or adding notes |
| **Pattern classifier** | Labels every part of a chart: stream, jumpstream, handstream, chordstream, jack, chordjack, trill, jumptrill, split trill, roll, inverse, hold + tap, LN, slow. Gives sections with speed (`1/4 @ 180`), NPS, anchors and minijacks, plus the share of the map's time and of its notes per pattern and per skillset. In the editor: a coloured lane next to the playfield, a Patterns tab, and "select all notes of a pattern" so the tools can act on, for example, only the jumptrills |
| **Auto-mapper** | Audio → onsets (spectral flux) → BPM and offset → beat-grid snap → density filter → chords → **pattern engine** → LNs. Styles: balanced, stream, jumpstream, chordjack, technical, long notes. Five difficulty presets plus sliders, or a **target star rating**. It can fill a time range only, so you can generate a section and then edit it by hand |

![The maniamap editor with a generated 7K chart](editor.png)

Everything runs locally. The browser app needs no server and does not upload any data.

## Windows

maniamap runs natively on Windows 10 and 11 (Node.js 20+; ffmpeg and git for the command line and the AI). The Windows release (`maniamap-<version>-windows.zip`) has the same prebuilt app as the Linux one, with `install.ps1` (double-click `install.cmd`) instead of `install.sh` and PowerShell versions of the engine setups (`scripts/setup-mapperatorinator.ps1`, `scripts/setup-mug-diffusion.ps1`, `scripts/lib/ensure-uv.ps1`), which `maniamap setup ai|mug` and the app's *Set up* button run on Windows. Differences from Linux (`src/paths.ts`): engines, LoRAs and uv in `%LOCALAPPDATA%\maniamap`, settings in `%APPDATA%\maniamap\config.json`, the app log in `%LOCALAPPDATA%\maniamap\logs`, engine Pythons in `.venv\Scripts\python.exe`, the browser opened with `start`, cancelling stops the whole process tree (`taskkill /T`), and with an NVIDIA GPU PyTorch comes from PyTorch's CUDA 12.8 index (PyPI's Windows wheels are CPU-only). `maniamap update` downloads the Windows zip. WSL is not supported: use the Windows version. CI tests the Windows package on every push (`windows-package`: install from the release zip with Windows PowerShell 5.1, the command, doctor, a command-line auto-map, the Generate screen and the editor timing workflow at 1K, 4K and 18K in Chromium, uninstall); *Actions → CI → Run workflow → AI* also runs the AI setup on the CPU and generates a chart.

## Install on Debian 13 (trixie)

```bash
sudo apt install git nodejs npm ffmpeg
```

```bash
git clone https://github.com/WaterLily5297/mapping.git maniamap && cd maniamap && ./install.sh
```

To update later, run `git pull && ./install.sh` in the same folder. (A source tarball works too: `tar xzf maniamap-src.tar.gz && cd maniamap && ./install.sh`.)

`install.sh` installs the dependencies, builds, runs the tests, and adds:

- the `maniamap` command (`~/.local/bin`)
- a **maniamap** entry in your applications menu

Root is only needed for `apt`, and `./install.sh --uninstall` removes both. Debian 13 ships Node 20, which is enough. ffmpeg is only needed by the CLI auto-mapper and by `rate`.

### Editor

```bash
maniamap editor
```

This starts a small local server (127.0.0.1 only) and opens maniamap in your browser, on the **Generate** screen. Press Ctrl+C in the terminal to stop it. The editor is a web page, but nothing leaves your computer. Browsers refuse to run it from a `file://` URL, which is why it needs the small server.

**Engines.** maniamap generates with one of three engines, and every result says which one made it:

| Engine | What it is | Quality | Speed (CPU) |
|---|---|---|---|
| **AI model** (default when installed) | Mapperatorinator V32, the osu!mania transformer trained on ranked maps (`OliBomby/Mapperatorinator-v32`, `gamemode=3` weights), conditioned on keys, stars, hold-note ratio, style tags and a **reference mapper** | the real thing | a few minutes per minute of song |
| **MuG Diffusion** (4K only, optional) | latent-diffusion charting model by Keytoyze, steered by stars, style (stream / jumpstream / chordjack / technical) and LN amount. **Weights and generated charts are non-commercial** | AI | a few minutes per 40 s of song (50 steps, CPU) |
| **Quick rules** | onset detection + the pattern engine and small learned models described below | draft quality | about a second |

Install the AI model once with `scripts/setup-mapperatorinator.sh` (see *AI mapper* below). Without it the app falls back to quick rules and says so on screen.

MuG Diffusion is optional: `scripts/setup-mug-diffusion.sh` clones it, creates its Python environment and fetches its weights. They only ship inside a 4.4 GB Windows bundle on Google Drive; the script reads the bundle's zip directory over HTTP range requests and downloads just `model.ckpt` (1.8 GB) and `model.yaml` (or pass `--zip` for a bundle you already have). maniamap runs it headless (`scripts/mug/mug_generate.py`, the same pipeline as MuG's web UI, without gradio), snaps to the detected or given timing, keeps MuG's `AIMode` tag and adds `mug-diffusion` to the tags. Then: `maniamap mug song.mp3 --stars 4 --style jumpstream`, `automap --engine mug`, or *AI · MuG Diffusion (4K)* on the Generate screen (the button appears when it is installed).

**Reference mapper.** The mania model was trained with a mapper token, so it can map in the style of mappers it knows. maniamap keeps a catalog of 356 such mania mappers with the key counts and star ranges of their ranked/loved maps (`src/ai/mappers.json`, built by `scripts/bench/build-mapper-catalog.ts` from the model's own tokenizer). *Style reference → Auto* picks the mapper with the most ranked maps at your key count and star rating; you can also choose one. On the command line: `maniamap ai-mappers --keys 4 --stars 7` lists them, `--mapper auto|NAME|ID` uses one. On 6 held-out 4K songs (30-second sections, the song's own mappers excluded) the reference mapper brought the AI's pattern mix closer to the ranked maps (skill-mix distance 0.50 → 0.40) at about the same rhythm accuracy (F1 0.90 → 0.89). The model maps easier than asked when it has a reference mapper, so maniamap raises its difficulty input by 0.3★, and the star adjustment does the rest. Caveat: the model was trained on ranked maps up to 2024 and may know some test songs, which flatters every AI number on ranked songs.

**Generate:** drop a song (or an `.osz`), check the detected BPM, pick keys, stars and style, and press Generate. An `.osz` brings its own timing: every red line is kept, so songs with tempo changes map on their real beat grid. Space plays the preview. *Variation* makes another chart with the same settings, *Full spread* adds easier difficulties to the mapset, and *Download mapset* gives one `.osz` with all of them. *Open in editor* continues by hand.

**Editor:** open a `.osz` (or a `.osu` plus its audio). Detect or tap the BPM on the **Timing** tab. Map by hand, live-map with Tab, or **Auto-map** a section. Check **Patterns** and **Check**. Then Export `.osz` and import it into osu!.

**Timing in the editor.** *Detect timing from audio…* runs the tempo-change detector (*Tempo detection* below) and shows the result as a proposal next to the chart's red lines: each line is *same*, *change* (a detected line within 100 ms of a chart line, with another time or BPM), *add* or *remove*. Nothing changes until you press *Apply timing*; *Cancel* discards it. Applying replaces the red lines only, as one undoable step: notes and SV (green) lines do not move, and each line keeps the chart's meter, sample settings and kiai (an added line takes them from the line in force there). Each line also shows *Bars by ear*: the meter (3/4 or 4/4) and first downbeat the audio suggests for its section (*Meter and bar starts* below); *Meter* chooses whether applying keeps the chart's meter (the default), uses the suggested one, or sets 4/4. The proposal also says how many of the song's strong hits fall on the grid now and with the proposal. A proposal made for other audio, another chart or before a red line was edited cannot be applied (detect again). The grid, snapping, Auto-map and export use the chart's red lines.

**Meter and bar starts.** For each detected section the editor's proposal also suggests a meter and the first downbeat (`src/automap/meter.ts`): every beat gets an accent from the low band (kick, bass), the full spectral flux and how much the sound changes there (a new chord or bar), the beats are grouped by their place in a bar of 3 or 4, and the meter whose strongest place stands out most wins; that place is the downbeat. 3/4 has to score 1.5 times 4/4 (ranked charts are 4/4 in 910 of 927 songs; 65 use 3/4 somewhere). Against ranked maps given their own BPM and offset (`scripts/bench/meter-bench.ts`; tuned on 256 training songs, 414 sections, 13 in 3/4): meter right in 97.3% of sections (always 4/4: 96.9%), 3/4 found in 54% of the 3/4 sections with 58% of its 3/4 calls right, and the bar start on the mapper's bar line in 80% of sections where the meter is right (25% by chance). On 400 held-out songs (671 sections, 38 in 3/4) it holds: meter right in 94.9% (always 4/4: 94.3%), 3/4 found in 66% with 54% of calls right, bar start right in 86.2% (25% by chance). Applying with *use the meter and bar start the audio suggests* moves only the first red line, by whole beats (osu! extends it backwards, so the grid stays and only the bar lines move); later lines keep their place, which is the tempo change.

**Half or double tempo.** Each detected line can be switched to half or double its BPM in the proposal before applying. The tempo model's score of the chosen tempo is compared with the candidates at half and double it (`src/automap/pulse.ts`); a gap under 1.5 marks the line *also fits*. On 203 one-tempo training songs the detector picked an octave of the mapper's BPM on 24; the mark caught 10 of them and appeared on 26 of the 175 songs it got right (`scripts/bench/pulse-bench.ts`), so it is a hint to check, not a verdict.

**Grid check.** *Check the grid against the audio* compares the chart's red lines with the strong onsets (the upper half by strength) in 8 s windows, 4 s apart (`src/automap/timingcheck.ts`): the share within 20 ms of a 1/4 or 1/3 tick, the median offset of the onsets near a beat or half beat (+ = the music is later than the grid), and whether off-beats sit on the 1/3 grid. A window is flagged when the offset is beyond 12 ms, under 55% of its hits are on the grid, or most off-beats are triplets; neighbouring flagged windows are merged and described (a steady offset, a beat that moves against the grid, a loose grid, triplets). *Propose a fix* on a flagged part (`src/automap/timingfix.ts`) measures that part's tempo and phase on its own, places a red line on the beat where the whole song fits best (and one back to the previous grid after the part if that fits better still), and offers it only if the fit improves by 2%; it opens in the proposal table. The grid check also scans each red line's section in 32-beat windows (16 apart) for bars of another meter (`meterScan` in `meter.ts`); two confident windows in a row (confidence ≥ 0.4) are listed as "bars of 3 here; the red line says 4/4", and *Propose a fix* offers red lines at the same BPM in the heard meter from its bar start and back after the part. On 80 training songs (`scripts/bench/meter-scan-bench.ts`, the ranked red lines given with the first line's meter everywhere) it found the change in 21 of 40 songs that change meter, and flagged 2 of 40 steady songs. On a two-tempo click track with only the first red line, it finds the second tempo at the right beat on a 90 s song and on a 50 s clip.

**Recurring phrases.** *Editor → Phrases → Find repeats* looks for passages the music repeats (`src/automap/phrases.ts`).

- **Bars:** they come from the chart's own red lines and meters, so tempo and meter changes are followed.
- **What each bar is described by:**
  - rhythm: onset strength and the three bands at every 1/4 beat;
  - harmony: a 12-pitch-class chroma per beat, computed from the audio;
  - timbre: loudness and brightness.
- **Finding repeats:** bars of the same meter are compared, giving a weighted cosine self-similarity. A repeat is a run of 4+ bars, each alike to the bar a fixed number of bars later (4 bars or more), with one unlike bar allowed inside. "Alike" is decided per song (Otsu split of the song's own bar similarities, kept between 0.78 and 0.9).
- **Families:** runs of the same passage form a family. Each later occurrence is aligned bar by bar to the first and marked:
  - *same*: alike on the whole (0.8+) and in every bar;
  - *changed*: the bars below the threshold are named;
  - *partial*.
- **Tuning on ranked charts** (`scripts/bench/phrase-bench.ts`): two bars that sound more alike are charted more alike by ranked mappers. On 120 training songs, bar pairs under 0.70 had no more rhythm in common than random pairs, and pairs of 0.80 and up overlapped 0.8–0.95. With the floor at 0.78, the repeats found share 0.81 of their chart rhythm, against 0.60 for random bar pairs as far apart (pattern overlap 0.42 vs 0.26). On 120 held-out songs this holds: 102 have repeats (19% of their mapped bars), charted with 0.84 rhythm overlap against 0.58 for random pairs, and 0.90 for the repeats marked *same* (pattern overlap 0.46 vs 0.26).

The findings change nothing:

- **Review:** you approve or dismiss repeats (cues kept for this editing session), and click one to jump there.
- **Copy A here:** copies the first occurrence's notes onto a repeat (`src/tools/phrasecopy.ts`).
  - The copy goes beat by beat through the red lines, so a repeat at another tempo lands on its own grid, and holds keep their length in beats.
  - Columns can be mirrored.
  - The merge stays local, like a generated range: notes outside the target and holds crossing into it stay. With *keep notes already there* (the default), the copy only fills free spots.
  - It is one undoable step.
  - On a *changed* repeat, *skip bars that sound different* (on by default) leaves those bars as they are, for the mapper to chart. Holds that would run into them end before them.
  - *Add notes for sounds the repeat adds* (off by default) gives each onset the repeat has where the first passage has none at the same beat position (within 1/8 beat), for example extra percussion or a fill, a single note on the chart's grid, in the column least used around it. Presence decides, not loudness: onset strengths vary between repeats, and kicks read weak in spectral flux.
- **Review marks are saved:**
  - Approve and dismiss marks are kept per chart in the browser, and written into the exported `.osz` as `maniamap-cues.json`, so they come back when the mapset is opened again.
  - They are separate from the notes, so undo does not touch them.
  - *Find repeats* shows them on the occurrences they belong to.

**Instruments and vocals.** *Editor → Sources* shows where each part starts and stops. There are three kinds of record, and they stay apart (`src/tools/annotations.ts`):

- a **found region** is an acoustic finding: a part, a span, an uncertainty on each edge (ms), a confidence (0–1) and where it came from. It is never edited. Finding again from the same origin (the mix, a stem file, a MIDI file) replaces that origin's findings only. A finding's id comes from its origin, part and span, so a rejection, or the link from an annotation, survives finding the same thing again.
- an **annotation** is the mapper's: a finding they accepted, or a region added by hand. It keeps its attribution (origin and finding), records whether its edges or name were corrected, and is a draft or approved.
- **chart notes** are in the Beatmap. Nothing in Sources reads or changes them, and nothing in it depends on the key count.

Where findings come from (`src/automap/sources.ts`, `src/core/midi.ts`):

- **Stems** (most reliable). Each stem is decoded to mono 22.05 kHz and its level measured in 20 ms frames. It plays where it is within 35 dB of its own loud parts (95th percentile, and above −70 dBFS), with 6 dB hysteresis. Gaps shorter than *Join gaps under* (0.6 s by default: a breath) are bridged, and regions shorter than 0.25 s dropped. An edge sits halfway through the level's crossing from quiet to playing, and its uncertainty is half that crossing plus half a frame (±20 ms on a clean stem). Confidence is at most 0.95. The stem's name comes from its file name ("Song - Vocals.wav" → vocals). Its onsets are cross-correlated with the song's within ±2 s: an offset is applied only when one lag clearly wins (6 standard deviations above the other lags, and 10% above the next-best peak). On a steady beat a beat early fits as well, so then the stem is taken as it is: stems exported from one session start together.
- **The voice and the background, separated on this computer** (next most reliable).
  - What runs: *Separate voice and background* runs Demucs (`scripts/sep/separate.py`, `src/ai/separation.ts`), a separation model by Meta, MIT licence.
  - Install: it is installed once with *Set up* in the panel or `maniamap setup separation` (`scripts/setup-separation.sh`/`.ps1`: its own Python environment, about 1.3 GB). The `htdemucs_ft` weights come from the authors' Hugging Face repository as safetensors and are kept in the install folder. After that, separation runs offline and nothing is uploaded.
  - Which model: only the bag's fine-tuned vocal model runs (a quarter of the work). The **background is the song minus the voice**, so the two add up to the song exactly. `--parts all` (command line) runs all four models and also writes drums, bass and other.
  - Speed: about half the song's length on a 4-core CPU (a 3:40 song in about 2:20; a 20 s clip in 13 s on a GitHub Windows runner), and seconds on an NVIDIA GPU.
  - Regions: the stems come back as FLAC, are decoded like loaded stems, and get regions labelled *separated from the mix (Demucs htdemucs_ft)*. A separated part plays within 30 dB of its loud parts (a real stem: 35) and only where it is at least −30 dB against the mix, so the faint leakage of a loud band into the separated voice is not taken as singing; confidence at most 0.9. *Listen to* plays the voice only or the background only from the same position (analysis, waveform and export keep the song); *Save the stems* downloads both.
  - **Measured on held-out songs** (`scripts/bench/separation-bench.ts`): 14 songs of the MUSDB18-HQ test set (not used to train Demucs) with their true vocal stems, 3–6 minutes each, sung 13–92% of the time. Separation quality there: SDR 1.1–6.5 dB (median 5.3; computed at 22.05 kHz mono, rough). The regions found in the separated voice are compared with the true voice, frame by frame (20 ms) and edge by edge:
    - against clear singing in the true stem (within 25 dB of its loud parts): **93.3% of frames right** (precision 92%, recall 94%). True starts are a median **20 ms** from a found start: 65% within 50 ms, 71% within 100 ms, 83% within 250 ms. Ends are a median 80 ms off (57% within 100 ms). There are 1.6 found regions per true region: a sung line is sometimes split at a short breath.
    - against everything audible in the true stem (35 dB, breaths and quiet noise included): 90.5% of frames, starts a median 110 ms off. The difference is mostly breaths before a line, which the separator drops.
    - the method for real stems (35 dB, no gate) on the separated voice: 85% of frames. The faint band leakage counts as singing there, which is why separated parts get their own threshold and the gate.
    - the settings were chosen on the first 10 of these songs (the gate at −30, −33, −36 and −40 dB all scored within about a point). On those 10 the result was 94.5%; with 4 more songs that played no part in the choice it is 93.3%, the figure to expect.
    - A separator is not exact: where an edge matters, listen to the voice only and set it with *Start = now* / *End = now*.
- **MIDI.** Format 0 and 1 files are read (note on/off, tempo map, track names, programs). Each track is a part, split by channel when a track has several; channel 10 is drums, and unnamed tracks take their General MIDI family. Notes join into regions across rests shorter than the gap setting. Confidence is 0.9, with exact edges. The note starts are lined up with the song's onsets within ±5 s under the same clarity rule; otherwise the file is taken from 0 ms as written.
- **The mix alone** (low confidence, marked as an estimate).
  - The method is harmonic/percussive separation by median filtering. The mix is resampled to 11.025 kHz and analysed in 93 ms windows with 23 ms hops; the medians run over 17 frames (time) and 17 bins (frequency), with soft masks. No trained model is used.
  - Drums: the rises of the noise-like percussive energy above 250 Hz (percussive energy weighted by its spectral flatness squared). So a loud bass does not hide the drums, and a synth's note changes, which are narrow-band, are not counted as drums.
  - Bass: the harmonic energy at 40–250 Hz, counted where it carries at least 6% of the mix.
  - **Melody or vocals:** the harmonic energy at 250–3400 Hz, counted where it carries at least 8% of the mix.
  - Energies are averaged over 0.5 s. A part plays within 12 dB (drums) or 18 dB (others) of its loud parts; regions shorter than 2 s are dropped, gaps under 1.5 s bridged, and regions that are mostly bridged gaps dropped.
  - Confidence is capped at 0.6 for drums, 0.5 for bass and 0.4 for melody or vocals, scaled by how far above the threshold the part plays.
  - The estimate runs in a worker: about 6.5 s for a 6-minute song.
  - What it is good for is section-scale instrumentation: where the drums or the bass stop (a breakdown, an intro). In a dense mix the mid-range part plays almost everywhere.
  - It does not say which part is a voice. We tried pitch movement (the strongest partial's change per frame, which catches vibrato and glides). It separated a sung line from a steady synth in synthetic tests, but on real songs two instrumental tracks scored as high as a vocal one (share of moving frames 0.54 and 0.47, against 0.46). So the label stays "melody or vocals". For the voice, use *Separate voice and background* (above) or load a vocal stem.

Review and correction:

- **Accept** turns a finding into an approved annotation (*Accept all* does it for a part); **Reject** greys a finding out.
- On an annotation:
  - *Start = now* and *End = now* set an edge from the playback position (an end before the start swaps them);
  - the name field renames it;
  - *Approve*/*Unapprove* toggles draft and cue;
  - *Delete* removes the annotation (its finding stays);
  - *Use as range* sets the auto-map range to it.
- *Add at the cursor* starts a hand-made region.
- Clicking a row jumps there.
- Findings (faint) and annotations are drawn in a strip on the overview, coloured by part.
- Everything is kept per chart in the browser and written into the exported `.osz` as `maniamap-annotations.json`.

**Tests.**

- `test/sources.test.ts` (synthetic signals):
  - stem edges within 60 ms, with a breath bridged;
  - a 300 ms late stem lined up, while a steady-beat stem is left alone;
  - a mix with drums 0–20 s, bass 6–26 s, a sung line 10–18 s and a synth 22–30 s, each found within 1.2 s, with the synth's note changes not taken as drums;
  - MIDI parsing and regions;
  - the record rules.
- `scripts/e2e/editor-separation.mjs` runs the real separation from the panel at 1K, 4K and 18K on a 40 s excerpt of a held-out test song with its true vocal stem (MUSDB18-HQ, research use, so it is not in the repository): the voice regions agree with the true voice on 97.4% of 20 ms frames; listening, saving the stems and the `.osz` round trip work, and the chart is unchanged. A second editor without separation offers the setup instead. CI (on request) installs separation on Linux and Windows and separates a clip.
- `scripts/e2e/editor-sources.mjs` runs the whole panel in a browser at 1K, 4K and 18K. It covers estimate, stem, MIDI, accept, correct, rename, use as range, reject, add, and the `.osz` round trip, and checks that the chart is unchanged throughout.

**Auto-map across tempo changes.** With *use the chart's timing* on, Quick rules gets every red line of the chart (presets and target stars alike), so each tempo section is mapped on its own grid, and holds end on the grid in force where they end. Off, a whole-song result uses the generator's own timing and its red lines replace the chart's (SV lines stay). A **range** is always mapped on the chart's timing and never changes it (a chart without red lines needs timing first), and the merge stays inside the range: notes that start and end in it are replaced; notes outside it and holds crossing either edge stay as they are; a new note that would land on or under one of them is left out, and a new hold is cut back to the last grid tick before the range end or the next note in its column (a plain note if less than a tick is left). Nothing else in the chart is cleaned up or moved, and the range must have the chart's key count. All of this works the same from 1K to 18K (`src/tools/timingedit.ts`).

### Sound-driven generation

*Sound-driven* (Generate screen engine, the editor's Compose → Generate panel, `automap --engine sound`) builds the chart from the song's own sounds, one by one. It uses no beat grid, no pattern library and no chart model (`src/automap/attacks.ts`, `src/automap/sounddriven.ts`). It was written for music that does not fit the usual structure: odd meters, free rhythm, sudden changes, noise, dense electronic textures.

**Attacks to the millisecond** (`attacks.ts`):

- **Bands and levels.** The mix is split into four bands with zero-phase filters: below 200 Hz, 200 Hz–1 kHz, 1–5 kHz, and above 5 kHz. Each band's level is measured in 2 ms windows every 0.5 ms.
- **Four ways to find a sound:**
  - a band rising over the loudest level of its previous 10–50 ms, above its ordinary fluctuation there;
  - spectral flux in 23 ms windows every 2.9 ms, per band, with a song-wide floor;
  - swells: a trough followed by at least 9 dB within 120 ms;
  - the beat-tracking onsets (46 ms flux), which hear a hit inside a dense texture where no band rises cleanly.
- **Which bands count.** A band takes part in a sound only within 25 dB of the sound's loudest band, so a click in an empty band is not a sound. Sounds are merged per 12 ms.
- **Timing.** The time is the steepest point of the rise, interpolated.
- **What each sound records:** rise per band, levels, salience against the surrounding 4 s, centroid, flatness, pitch (YIN), pan, rise time, and sustain (until it is 10 dB down or the next sound in its band starts).
- **Accuracy on 136 synthetic irregular onsets** (kicks, hats, plucks, swells, glitch clicks, noise bursts, bass glides over a drone):
  - median error 1.1 ms, 90% within 10 ms, no false sounds;
  - the 40 ms swell reads 12 ms late, by nature;
  - the beat-tracking onsets found 57 of the 136, with errors around 20 ms.

**Against ranked charts** (`scripts/bench/attack-bench.ts`):

- **Sync lead.** In ranked charts that play in sync in osu!, notes sit a median 18 ms (−15 to −22) before the acoustic attack as decoded here. This is not a delay in the dataset's audio: its Opus files line up with the original MP3s to the sample. Notes are therefore placed SYNC_LEAD_MS = −18 ms from the attack: one constant, no rounding.
- **Notes without a sound.** In dense high-difficulty 4K charts, only about a third of the notes have a detected sound within 10 ms. These are stream fills over continuous synths: the pattern-first mapping this engine is meant not to do.

**Do ranked mappers follow Sound Direction?** (`scripts/bench/direction-bench.ts`, 40 songs, 4K):

- When the mix's pitch moves at least a semitone between consecutive single notes, the lane moves the same way in 52% of the steps that move: chance.
- When the pitch repeats, the note stays in its lane only 8% of the time.
- Following the sound's direction is a design choice; it cannot be learned from ranked charts.

**Choosing and placing notes** (`sounddriven.ts`):

- **Weights.** Each sound's weight combines:
  - w_A: salience and how hard it hits;
  - w_T: a change of the kind of sound (band, tonal or noise, brightness);
  - w_V: pitched sounds, more inside the voice's regions from Sources;
  - a bonus for entering after a silence.
- **Sound Priority marks** raise the sounds of their focus (drums, voice or melody) inside the mark and lower everything else a little.
- **How many notes.** A threshold on the weight is bisected for the target stars, together with an accent level that gives strong sounds an extra chord note. The search keeps the combination that reaches the target with the fewest notes moved or left out.
- **When the song is too sparse.** If the song's sounds cannot reach the target, the chart says how far it got and adds nothing.
- **Lanes.** Each sound has a position relative to the surrounding ±6 s: its pitch when it has one, else its brightness, partly its pan in a wide mix.
  - Low sounds go left and high sounds right.
  - Direction is strict per kind of sound (tonal, low, noise, other): up moves right, down moves left, and the same sound stays in its lane.
  - A line that runs past an edge restarts from the other side, like a roll.
  - Sounds with several strong bands become chords, low bands to the left.
  - A sound that lasts becomes a hold as long as the sound; a new attack may end an earlier hold early.
- **Playability** comes last, as limits measured on ranked charts per key count (`scripts/bench/limits-bench.ts`). The hard limits are 75% of the ranked 5th percentiles: those are typical tightest spacings, not floors.

| 4K, stars | 1–2 | 2–3 | 3–4 | 4–5 | 5–6 | 6–7 | 7–8 | 8–9 |
|---|---|---|---|---|---|---|---|---|
| shortest lane repeat (ms) | 341 | 273 | 178 | 150 | 125 | 115 | 101 | 85 |
| shortest gap between rows (ms) | 159 | 125 | 81 | 68 | 50 | 47 | 41 | 37 |
| largest chord | 2 | 2 | 3 | 3 | 3 | 3 | 3 | 4 |

- **Other key counts.** Lane repeats grow about (keys/4)^0.25 (at 4–5★: 5K 172 ms, 6K 184 ms, 8K 182 ms, 10K 206 ms). Row gaps hardly depend on the key count. Chords grow with the keys as the stars rise (8K: 5 at 6–7★; 10K: 5–6 at 7–8★) but stay at 2 at low stars on every key count.
- **Corrections.** A note whose lane is busy moves to the nearest free lane that keeps its direction; else the nearest free lane; else the sound is left out. Every correction is counted.

**Falaise** (the user's experimental electronic track, 3:54) was the test case for the rework:

- **Before:** the beat analysis forced it onto one 288 BPM grid and called 98% of hits "on grid" (at 52 ms per 1/4 tick almost anything is).
- **Detection now:** 1,542 sounds. The near-silent intro has few; the pulsing noise section at the end has 6–13 a second.
- **Charts:**

| target | result | notes | sounds left out | direction kept |
|---|---|---|---|---|
| 3★ | 3.0★ | 429 | 0 | 72% |
| 4.5★ | 4.2★ (its sounds' ceiling here) | 1,238 | 0 | 72% |
| 6★ | 6.0★ | 1,303 | 0 | 87% |

**Unsnapped notes.** The notes are not snapped, which is fine to play but outside the ranking criteria. `snapWithinMs` can move notes that are already within a few ms of the grid onto it.

**Tests.** `test/sounddriven.test.ts`:

- attack timing on irregular sounds (median under 2 ms);
- the melody's direction on 4K, 7K and 18K;
- holds as long as the sound;
- the measured limits on every key count from 1K to 18K;
- Sound Priority and its focus, the weights, and range-only regeneration.

### Instrument-based generation

In Sources, **Separate all instruments (6 parts)** runs Demucs locally and makes drums, bass, guitar,
piano, vocals and other available for playback, region review and analysis. Background is available
for listening. The six-part weights download on first use and run from cache afterward. In the Compose Workbench,
separate or load stems, audition them in the mixer, exclude individual parts, and preview or apply
the chart. The preview timeline marks dense seconds, short pitch excursions rejected by the tracker,
and strong changes in brightness or attack within a part. Timbre markers show both measurements for
the two sounds and start playback at the earlier sound. **Build from instruments** uses the selected stems. With just
the mix, timbre rules give labelled instrument guesses and the pitch tracker follows the dominant
line. Synthesizers are part of Demucs' other stem. A named synth stem supplies an independent track.
The standalone Generate screen uses the separated stems when Demucs is installed. The CLI offers
`automap --engine sound --instruments` and `separate --parts instruments`.

`musicmap.ts` keeps attacks, timbre, pitched notes and estimated polyphony for each part. Overlapping
four-second windows track the lead and its relationship to other parts. A relative level gate
filters separated events more than 30 dB below the loudest local stem. A separated vocal gets
priority as lead when it is within 15 dB of the loudest competing pitched part besides bass. The song bar shows active
parts and the tension curve. The Generate panel shows the lead near the cursor and the instrument,
role, attack, brightness, decay and distortion estimate for a nearby sound. Distortion is a feature
of the spectrum, so overtones and several simultaneous pitches can also raise it.

`musicchart.ts` selects events by their articulation, timbre, role and musical tension and applies
Sound Priority marks. Notes use detected attacks or settled pitch changes with the 18 ms sync lead.
The main line gets the widest lane band where key count permits. Continuing pitched lines follow
the direction of the pitch change, and unpitched sounds can follow brightness. When a direction or
repeat has no playable lane, the event is skipped. Chords need simultaneous parts or detected
polyphony. Holds keep the tracked end. Analysis and charting remain separate so the same music map
can generate 1K through 18K, with the reached stars reported.

**Real-audio spot check.** `scripts/bench/instrument-bench.ts` evaluated seconds 30–65 of the first two
complete test tracks in the first published MUSDB18-HQ validation shard. It used htdemucs_6s on CPU
with zero random shifts and 22.05 kHz mono input to the TypeScript analysis. Guitar, piano and other
were summed for the four reference classes. Results apply to these two excerpts.

| Measurement | Result |
| --- | ---: |
| Mix attacks attributed to the dominant stem in the following 40 ms | 513/547 (93.8%) |
| Separated-vocal note precision | 220/311 (70.7%) |
| Separated-vocal note recall | 220/311 (70.7%) |
| Vocal chosen as lead in windows with at least 25% reference singing | 28/29 (96.6%) |

Vocal note matching uses the tracker on the original vocal stem as its reference, with one-to-one
matches within 50 ms and half a semitone. The corpus groups guitars, piano and synths into other,
so it cannot verify those labels individually. [MUSDB18-HQ](https://doi.org/10.5281/zenodo.3338373)

#### Falaise regression

The old tracker could switch between a fundamental and a longer plausible period as the balance
of partials changed in a stem. A short excursion could then become a new melody note. The tracker
now normalizes the overlap, prefers the shortest credible period and requires 80 ms of consistent
pitch to confirm a leap without a fresh attack. A confirmed change starts at its first supporting
frame. A detected attack keeps its millisecond time. Chart lanes use the original melody interval
to distinguish a leap from the accumulated pitch change across notes left out of the chart.
[YIN paper](https://www.ee.columbia.edu/~dpwe/papers/deChevK02-yin.pdf)

Pitch-only cues need stable, clear evidence before entering the chart. Each extra chord pitch needs
a separate spectral peak. The measured row gap and a rolling one-second limit keep bursts playable.
The rolling limit is applied after the star search chooses an event threshold, so the search cannot
refill the chart with weaker events. The output reports the resulting stars.

The same six local stems were used for both runs, generated by `htdemucs_6s` with `--shifts 0`.
The chart was 4K with a 3.5★ target. Audio and stems stay local.

| Measurement | Before | After |
| --- | ---: | ---: |
| Star Rating Rebirth | 3.52 | 3.14 |
| Notes | 1,560 | 1,173 |
| Peak notes in any rolling second | 19 | 15 |
| Chart leaps flagged | 455 | 66 |
| Exact octave changes in the raw stem analyses | 679 | 299 |
| Chart rows matched to a detected attack | 881 | 897 |
| Note starts or hold ends without a matching event | 0 | 0 |

The attack detector returned the same times on both runs. The chart check compares note heads and
hold ends with the detected events after the unchanged 18 ms sync lead. It checks timing and
selection, with synthetic octave tests providing known pitches and starts. Falaise has no annotated
pitch reference for this comparison.

Run `npx tsx scripts/bench/instrument-chart-bench.ts STEM_DIR 4 3.5` to repeat the chart analysis.
`STEM_DIR` contains `drums.f32`, `bass.f32`, `guitar.f32`, `piano.f32`, `vocals.f32`, and `other.f32`
at 22.05 kHz mono, in little-endian float32 format. Generate the six stems with
`scripts/sep/separate.py SONG --out STEM_DIR --parts instruments --shifts 0` in the Demucs Python
environment and convert each FLAC with `ffmpeg -i INPUT.flac -ac 1 -ar 22050 -f f32le OUTPUT.f32`.

#### Ranked lane placement for 4K and 7K

The music analysis chooses the notes and their timing. Once that chart is complete, a small model
scores playable lane alternatives using patterns learned from human Ranked rows. The pass preserves
every start, hold release, chord size, and pitch or brightness direction. Instrument bands and
playability limits still apply. Larger changes in brightness or attack hardness give the original
lane more weight. In Compose, toggle **Ranked lane placement** under **Generation settings** and
preview the same scope again. The model ships with the app and runs offline.

Training used the first ten compressed partial-train Parquet shards (3,000 recording records) from
the dataset below. The trainer selected osu!mania Ranked charts approved in 2014–2022, with a
community rating of at least 8/10, rated 2.5–8★, and at least 180 notes. It kept one chart per
recording hash per key count, capped each mapper at five charts, and held out mappers and their
recordings by mapper ID. [project-riz/osu-beatmaps](https://huggingface.co/datasets/project-riz/osu-beatmaps)

| Keys | Training recordings | Held-out recordings | Held-out loss, uniform → fitted (nats per row) |
| --- | ---: | ---: | ---: |
| 4K | 133 | 19 | 1.521 → 1.105 |
| 7K | 34 | 7 | 2.620 → 2.232 |

To reproduce the fit, read the Parquet `json` column, flatten each record's `beatmaps` array, and
give each beatmap its parent record's `audio_hash`. Write the beatmaps as JSONL with non-finite
metadata values converted to null. Run
`npx tsx scripts/bench/train-lane-model.ts OUTPUT.json CHARTS.jsonl`. The repository ships the fitted
weights only.

For Falaise, both passes used the same separated stems and 3.5★ target. Mean travel is the distance
between successive row centers as a fraction of keyboard width, for rows within 800 ms. Fast
same-hand overload counts rows with three or more notes for one hand within a quarter beat of
the preceding row (120 BPM benchmark timing).

| Keys | Notes / holds | Mean travel | Fast same-hand overloads | Stars |
| --- | ---: | ---: | ---: | ---: |
| 4K | 1,173 / 20 | 0.391 → 0.384 | 0 → 0 | 3.14 → 3.14 |
| 7K | 874 / 10 | 0.322 → 0.289 | 7 → 2 | 2.83 → 2.90 |

All starts and releases matched, and the 580 pitch and brightness direction checks passed. Both
layouts can be previewed in the Workbench for a hands-on comparison. To repeat the measurements,
run `npx tsx scripts/bench/instrument-chart-bench.ts STEM_DIR 4 3.5 --compare-lanes`.

The Falaise preview marked the other stem near 1:29.17, where spectral centroid rose from 896 to
1,453 Hz and the measured attack shortened from 64 to 2 ms. Near 2:13.29, the drum stem's centroid
fell from 3,200 to 383 Hz between two attacks. These are estimates from the separated audio.

### Vibe Mapping (time, length and stereo position as heard)

In Compose → Generate, **Vibe Mapping** is a choice separate from instrument building and the
Ranked lane model. The chart is the song's sounds: each sound's start, its length and where it sits
between the speakers. Nothing in `src/automap/vibemapping.ts` was fitted to charts. There is no grid,
no sync lead, no thinning to a star target, no chord or jack reduction and no pattern. The star
rating is reported, not chosen.

**Sounds.** Attacks are found per frequency band (< 200 Hz, < 1 kHz, < 5 kHz, above) with the
attack detector (`perBand`, `requireRise`):
- The same sound reported by several detectors in one band within 12 ms is one attack.
- Attacks in different bands stay apart until their positions are known; pieces within 12 ms at
  the same place (|Δx| < 0.15) are then one sound across bands.
- A per-band noise gate keeps quiet-passage flicker out: a band attack must stand 12 dB over the
  band's local floor and within 50 dB of the song's loudest moment.
- A weak attack within 30 ms before a stronger one in the same band, whose own frequencies did not
  rise 10 dB, is the zero-phase band filter's echo of that sound and is dropped.

**Position.** In the window after the attack (up to 46 ms, shorter when the band attacks again
sooner) against the same window before it:
- Each FFT bin in the bands that rose counts by the energy it gained, at its left/right balance
  after the attack. Where the bin already held a quarter of that energy (another sound at the same
  frequency), the balance of what each channel gained is used instead.
- Each bin's position is x = asin((R − L)/(R + L)) · 2/π, the equal-power pan law inverted.
- An energy-weighted histogram of x has one peak per source. Separate peaks are simultaneous sounds
  at different places: at least 0.3 apart, each over 20% of the new energy, with a dip between them.
- A sound's position is the energy-weighted mean x of the bins within ±0.15 of its peak.

**Lane.** The keyboard splits −1…1 into equal parts. The centre rule is fixed:
- |x| < 0.05 is centred.
- An odd key count puts centred sounds in the middle lane.
- An even key count, which has no middle lane, puts them in the lane just left of the centre.
- Mono audio (one channel, or two identical ones) centres every sound.

Loaded stereo stems and separated parts keep both channels through to analysis. Nothing is mixed
down to mono first.

**Length.** A sound lasting at least **hold from** (100 ms by default) is a hold to its measured
end; the length is never changed for playability. The end is first the band level: 10 dB under the
sound's peak, or the next sound in its band. When other sounds are involved, the sound is followed
on its own frequencies instead:
- **Who is followed:**
  - a sound whose band was cut by a later sound;
  - a sound starting while an earlier sound in its band still rings;
  - a sound struck again.
- **Signature bins:** the FFT bins where the sound at least doubled the energy at its attack.
  They are weighted by the sound's own left/right shares and followed every 10 ms in 46 ms windows.
- **End:** the sound ends where the signature energy (median of three frames) falls 10 dB under
  its strongest frame in the first 60 ms. It also ends when it is back to twice what those
  frequencies held just before the sound.
- **A later sound at nearly the same place** (|Δx| < 0.5) takes away the bins where it doubled the
  energy. A later sound elsewhere is told apart by the channels.
- **Struck again:** a later sound at the same place in the same band that raises the sound's own
  frequencies by 1.5 dB or more, while bringing little elsewhere, struck the same pitch again. The
  earlier sound ends there, and the later one is followed on its frequencies.
- **Masked:** if what is left of the sound is under 20% of its energy, a later sound took over its
  frequencies. The sound ends at that start, marked `masked` (not separable in the mix alone).

**Measured.**
- **Synthetic overlaps** (`npx tsx scripts/bench/vibe-bench.ts overlap`): 7 cases covering
  - the same or another place and pitch;
  - a louder or quieter later sound;
  - a later sound that outlasts the first;
  - a pitch struck again.

  With the band level alone, the first sound ended 300–1,100 ms early and the second ran up to
  800 ms late. Followed, both starts are within 6 ms and both ends within 15 ms in every case.
  One limit remains: the same pitch on the other side at the same moment is placed at 0.4 instead
  of 0.8, because the two waves interfere in the shared bins.
- **Real music** (`scripts/bench/vibe-stem-bench.ts`): 8 MUSDB18-HQ test songs, 60 s excerpts.
  - The reference is the sounds found on each isolated stem, with band-level ends. Stem sounds
    under 10% of the mix's energy are left out, as inaudible in the mix.
  - Following overlapping sounds moved early LN ends (mix end over 50 ms before the stem's) from
    55.1% to 52.8% of 672 matched holds, and the median end error from −69 to −60 ms. Late ends
    went from 33 to 50.
  - Places marked `masked` (not separable in the mix) went from 72 to 43 per minute.
  - Following every sustained sound, not just those in an overlap, cut early ends to 44%. But it
    made 809 of 2,377 short stem sounds into holds over 100 ms too long, against 315: a sound's
    bins also carry other instruments' sustained energy. So only overlaps are followed.
  - The mix finds about a third of the sounds found on the separate stems (3,049 matched of 8,776).
    Most misses are bass and accompaniment under drums and voice, which the mix alone does not
    separate.

**What ended a sound.** The preview's sound table says how each end was found:
- `level`: the band fell 10 dB;
- `own-bins`: followed through later sounds;
- `masked`: struck again, or not separable;
- `audio-end`.

**Collisions.** Sounds are taken in a fixed order: time, then lane, position, band, source. A sound
whose lane is still held, or already has a note at that millisecond, cannot be written in a valid
`.osu`. It is listed with the sound that blocked it on the preview's **Collisions** track; nothing is
moved or shortened.

**Preview.** The preview's **Sounds** table lists every sound in the scope:
- detected and written start;
- end and how it was found;
- left/right shares;
- position and lane;
- written, or blocked by what.

Clicking a row, a collision or a timbre or density marker plays the mix from just before it.

### Editor workspaces: Compose, Timing & SV, Design & Replay

The editor has three workspaces, after osu!stable's top tabs (`src/ui/compose.ts`, `src/ui/timingdesign.ts`). Each shows its own sidebar tabs, and nothing that existed was removed.

**Compose** holds charting and the song's structure.

- **Song bar.** It shows the named sections (`src/automap/songmap.ts`):
  - Boundaries come from the music's self-similarity, plus energy jumps of 40% between 2-bar halves, at least 8 bars apart.
  - Names are a reading of loudness and onset activity together: Intro, Verse, Chorus or Drop, Break, Outro. Alike parts share a letter.
  - You can drag a boundary, and right-click a section to split, join, rename, mark it, or use it as the auto-map range.
  - It also shows the parts playing through most of each section (from Sources), the Sound Priority marks and the playhead.
- **Lanes.** The waveform can sit inside the lanes, low-saturated and see-through, with adjustable opacity, from the song or any stem. Detected attacks can show as ticks at the lane edge.
- **Right panel**, in four subtabs:
  - **Stems:** mute, solo and volume per track (the song, the separated voice and background, loaded stems), mixed and played in place of the song. Analysis and export keep the song. A radio button picks which waveform the lanes show.
  - **Patterns:** *Pattern Size* (Micro, Phrase, Bar, Section) sets the unit around the cursor that candidates and Generate work on. *What emerged here* lists the pattern classifier's reading of the charted notes. *Candidates* weigh the same sounds four ways (as heard, attack-led, timbre-led, voice-led), each with notes, stars and direction kept, to preview as outlines or use. Patterns are an outcome, never a starting point.
  - **Feel:** for the auto-map range, or what is on screen: shortest row gap and lane repeat, chord share, left/right hand load (a middle lane on its own for odd key counts), jacks, holds, peak notes per second, a lane-to-lane transition map, and the load per second (`src/analysis/feel.ts`).
  - **Generate:** sound-driven regeneration of a scope (Pattern Size at the cursor, the range, the priority marks, or the whole song) with stars, holds, w_A, w_T, w_V and sensitivity. *Preview* outlines the result; *Regenerate* merges it like a range auto-map (notes outside and holds crossing the edges stay), as one undoable step. *Sound Priority* marks can be suggested (a 2-bar mark where the energy jumps, the sounds thicken, or the voice enters, each with the focus that dominates there) or added for the scope, each with a focus.
- **Saving.** Sections and marks are kept per chart and saved in the `.osz` as `maniamap-compose.json`.

**Timing & SV** holds red lines, meter and snap (the Timing tab), plus scroll velocity (`src/tools/sv.ts`):

- set the speed at the cursor;
- ramp it over the range on the beat grid, linear or eased, returning to the speed in force after;
- remove it in the range;
- list the points.

The overview draws the speed as a line. Only green lines change.

**Design & Replay** holds song setup and testing:

- **Background:** written into the `.osz` and `[Events]`; an existing storyboard is kept.
- **Playtest (test play):** from the cursor, with the live-mapping keys. Start it with the toolbar's **Test play** button, Ctrl+Enter or the button here; Esc stops it and puts the cursor back where it started. Every press is judged as it happens (`LiveJudge` in `src/tools/judge.ts`, driven by `src/ui/testplay.ts`): hit notes disappear, missed ones fade, a held LN's head stays on the line, and the judgement, combo, accuracy and recent hit errors are drawn over the field. Editing is off while it runs. With hit ticks on, each key press clicks. **Offset (ms)** moves the play clock (what is drawn and what is judged) earlier by that much, for audio that is heard late; it is kept in this browser.
- **Replays:** `.osr` import, decompressed with LZMA-JS (MIT).

Playtests and replays are judged like osu!mania by OD (`src/tools/judge.ts`): MAX 16 ms, 300 at 64−3·OD, 200 at 97−3·OD, 100 at 127−3·OD, 50 at 151−3·OD, miss at 188−3·OD, with hold releases. Each run shows accuracy, mean error and UR. The heatmap shows the mean hit error per lane over time (blue early, red late, dark for misses), for one run or the difference between two.

**Frontend stack.** The editor stays on what it is: TypeScript, Vite and Canvas 2D, without a UI framework, served by the local Node server. It already runs offline on Windows and Linux, and the Python engines are managed by that server.

- One map state with undo is held by the editor.
- Panels re-render from it, and from their own small stores (annotations, compose state).
- The lanes are drawn as layers each frame: background waveform, priority bands and attack ticks, grid, notes, candidate outlines, judgement line.

`scripts/e2e/editor-compose.mjs` runs all of it in a browser on every key count from 1K to 18K: workspaces, sections, marks, preview, regenerate and undo, candidates, feel, SV, playtest, `.osr`, heatmap, background, and the `.osz` round trip.

### CLI

```bash
maniamap help
```

```bash
maniamap automap song.mp3 --keys 7 --stars 4.5 -o song.7k.osz          # AI model when installed (reference mapper: auto)
maniamap automap song.mp3 --keys 7 --stars 4.5 --engine rules          # instant rule-based draft
maniamap automap song.mp3 --keys 7 --difficulty hard -o song.7k.osz    # or use a preset
maniamap patterns map.osu                                                # pattern sections, category, suggested osu! tags
maniamap sr map.osu                                                      # star rating + difficulty graph
maniamap adjust map.osu --stars 3                                        # make a map easier/harder, cleanly
maniamap convert map.osu --keys 10                                       # 4K -> 10K, etc. (clean)
maniamap ln map.osu --preset hybrid                                      # rice -> LN (clean)
maniamap info map.osu                                                    # stats + star rating + problems
maniamap fullln map.osu --gap 0.25
maniamap shuffle map.osu --mode random --seed 42
maniamap rate map.osu --rate 1.2                                         # chart + audio via ffmpeg
maniamap automap song.mp3 --keys 4 --stars 3 --timing map.osu           # use a map's timing (tempo changes)
```

### The pattern engine and styles

Generated charts are built in patterns, the way mappers think, not note by note. Every beat gets a pattern family that fits its rhythm: rolls, trills and streams for fast single notes; jumpstream, jumptrills, split trills, brackets, chord rolls or chordjacks for fast chords; anchors and pitch-following chords for slower parts. A family usually carries on into the next beat, a rhythm that comes back within 8 beats usually gets the same (or mirrored) shape, chords are split over both hands, and there are no fast jacks (¼ beat or 90 ms apart) unless the style is about jacks.

| Style | What you get |
|---|---|
| **Auto** (default) | A learned model picks the style for every measure from the music and the star target (see below) |
| Balanced | A bit of everything, following the music |
| Stream | Rolls, trills and runs of single notes, few chords |
| Jumpstream | Streams with chords on the beats and half beats |
| Chordjack | Big chords that share columns: the jacks are intentional |
| Technical | Split trills, brackets, chord rolls and anchors |
| Long notes | Holds on sustained sounds with clean releases (hybrid LN) |

`automap song.mp3 --keys 7 --stars 4 --style jumpstream`, or the Style cards on the Generate screen.

**Auto style.** Mappers choose patterns from the music: streams where the hats run, jumpstream over driving beats, chordjack for heavy hits at high difficulty. `src/automap/stylemodel.ts` is a small model (multinomial logistic regression over 16 per-measure features: onset density and strength, loudness, sustain, low/mid/high band energy, pitch, tempo, key count and the star target) trained by `scripts/bench/train-style-model.ts` on 40,000 measures of ranked 4K–10K maps, labelled with the pattern classifier. It picks a style for every measure, smoothed over neighbouring measures so sections stay coherent; when a high target cannot be reached cleanly, loud sections lean towards chordjack.

**Learned rhythm.** Where notes go matters most. `src/automap/rhythmmodel.ts` scores every tick of the beat grid with how likely a mapper is to put a note there (logistic regression over flux, band energy, onset salience, loudness, a detected onset, the tick's place in the measure, tempo and the star target), trained by `scripts/bench/train-rhythm-model.ts` on 1.25 million ticks of ranked maps (including about 390 maps of 6–11★). The generator keeps the most likely ticks, as many as the density asks for; above the densest preset, the star search takes the model's next most likely ticks. On held-out songs it picks the ranked map's ticks 84% of the time at the ranked note count, against 60% for the old "loudest onsets on strong beats" rule. The grid also adapts to the tempo: it is never finer than 60 ms (a 284 BPM song gets 1/2, not 1/4).

*1.2:* the rhythm model now also sees the sounds around each tick (onset strength one grid step before and after, the tick's share of the strongest onset in its beat, onsets within a beat, loudness against the surrounding four beats) and has 32 hidden units on top of the linear part. It was trained on 5.4 million ticks from 1,672 ranked maps (1,097 songs; about 2,500 more songs were fetched for this). Retraining the linear model on the larger data alone changed nothing (held-out precision 0.845 → 0.848); the hidden layer and context are what use it: **0.862** on 781 held-out 4K/6K/7K maps, better in every key count and star range with a usable sample (7K 4–6★ 0.850 → 0.875, 6–8★ 0.833 → 0.847, 8★+ 0.855 → 0.862; 4K 4–6★ 0.847 → 0.867; 6K 4–6★ 0.855 → 0.874). Separate models per key count added nothing on top. In the generator, on the larger held-out set (927 songs, set id % 3 == 0):

| Held-out songs | Rhythm F1 (old → new) | songs better / worse | Skill-mix distance | Dirt (ranked maps) |
|---|---|---|---|---|
| 4K ~5★, 60 | 0.789 → **0.792** | 26 / 8 | 0.507 → 0.509 | 99 → 103 (166) |
| 6K ~4★, 26 | 0.785 → **0.795** | 15 / 4 | 0.390 → **0.371** | 89 → 90 (90) |
| 7K ~6★, 60 | 0.785 → **0.790** | 32 / 19 | 0.307 → 0.315 | 89 → 93 (106) |
| 4K ~7★, 60 | 0.767 → 0.767 | 10 / 12 | 0.654 → 0.653 | 106 → 109 (301) |
| 6K ~7★, 7 | 0.764 → **0.775** | 5 / 2 | 0.201 → 0.213 | 121 → 122 (146) |
| 7K ~8★, 60 | 0.769 → **0.771** | 39 / 21 | 0.258 → 0.256 | 106 → 113 (151) |

Those runs used the balanced style without long notes. *1.3:* at the app's defaults (auto style, long notes 0.25), hard 4K does reach its targets (0.07★ off); its weak point was pattern choice, with too much chordjack where ranked maps stream. The style model, retrained on 205,000 measures from about 3,000 songs (split by set id), is now used for 4K (`STYLE_MODELS_BY_KEYS` in `src/automap/stylemodel.ts`); 6K and 7K keep the previous one, which it did not beat. At the app's defaults on held-out songs:

| Held-out songs, app defaults | Star error | Rhythm F1 | Skill-mix distance | Dirt (ranked maps) |
|---|---|---|---|---|
| 4K ~5★, 60 | 0.025 | 0.775 | 0.447 → **0.432** | 136 (166) |
| 6K ~4★, 26 | 0.028 | 0.765 | 0.323 | 44 (90) |
| 7K ~6★, 60 | 0.030 | 0.816 | 0.271 | 75 (106) |
| 4K ~7★, 60 | 0.067 | 0.706 → **0.725** | 0.555 → **0.497** | 261 (301) |
| 6K ~7★, 7 | 0.027 | 0.777 | 0.276 | 121 (146) |
| 7K ~8★, 60 | 0.042 | 0.804 | 0.274 | 129 (151) |

**7K chord sizes.** The generator sized chords with a fixed curve over each row's strength, which gave 7K charts too many single notes and too many 5–6 note chords (6★+ training songs: 49% singles and 5% six-note chords, against 31% and 0.5% in the ranked maps), where ranked mappers use 2–4 note chords. Auto style in 7K now ranks the rows by strength and sizes them so that the song's mix follows the ranked 7K maps at that star range (`src/automap/chordtargets.ts`, built by `scripts/bench/chord-targets.ts` from training songs). On held-out songs, chord-size distance 0.224 → 0.161 around 6★ (45 better / 15 worse) and 0.244 → 0.155 at 6★+ (54 / 6), rhythm F1 0.816 → 0.817 and 0.804 → 0.809, pattern mix 0.271 → 0.276 and 0.274 → 0.253, dirt 75 → 73 and 129 → 101 (ranked 106 and 151). In 4K and 6K it was slightly worse, so they keep the curve.

**6K long notes.** With the default Long notes setting, 6K charts turned about a third of their notes into short holds, where ranked 6K rice maps hold about one note in ten, for longer; the extra holds added difficulty, so the star search dropped rows (15–25% fewer) and the rhythm match fell. 6K now asks the long-note model for 40% of the share and tilts its choice of end towards longer holds (one point of score per doubling of length; `placeLongNotes(..., lengthBias)`). Tuned on training songs (rhythm F1 0.794 → 0.807, pattern mix 0.258 → 0.239); on held-out songs rhythm F1 0.765 → 0.779 (20 better / 6 worse), pattern mix 0.323 → 0.330 (14 better / 11 worse). Fewer holds without the longer ends (0.1 or 0.15) gained rhythm but lost more pattern mix (0.342–0.352); `generator-bench --ln X --ln-length-bias B` compares.

**Detected tempo.** The benchmarks give the generator the ranked map's timing. With the tempo it detects itself (`generator-bench --detect`, as in the app), rhythm F1 drops by about 0.01 (7K 0.817 → 0.807, 4K 0.775 → 0.769): a doubled or halved BPM costs nothing (the grid is finer or coarser around the same times), a wrong tempo (3:2 or other) costs a lot (F1 0.17–0.77) but is rare. So the tempo choice is made in two steps: the octave family by `TEMPO_FAMILY_MODEL` (`src/automap/tempofamily.ts`, trained by `scripts/bench/train-tempo-family.ts` with any octave of the ranked BPM counted as right), then the BPM within it by `TEMPO_MODEL`. Held-out: errors other than an octave 11 → 6 of 617 songs; audio benchmark (360 songs) 3:2 errors 3 → 0, exact 321 → 323.

**Tempo changes.** Every benchmark above uses maps with one red line. On held-out maps with tempo changes (`generator-bench --multi`, generated with all their red lines) Quick rules was worse: 7K rhythm F1 0.759 against 0.817 on single-tempo songs, because measure styles, the fast-stream chord rules and the pattern engine's pace and jack limits used the first red line's beat everywhere. They now follow the local beat (`measuresOf()`, `beatAt` in `placeColumns`). On those songs, single tempo unchanged:

| Held-out songs with tempo changes | Rhythm F1 | Skill-mix distance | Chord-size distance | Star error |
|---|---|---|---|---|
| 4K ~5★, 40 | 0.755 → 0.774 | 0.454 → 0.425 | 0.217 → 0.192 | 0.095 → 0.054 |
| 4K 6★+, 40 | 0.706 → 0.711 | 0.518 → 0.515 | 0.293 → 0.272 | 0.098 → 0.060 |
| 7K ~6★, 40 | 0.759 → 0.770 | 0.325 → 0.323 | 0.192 → 0.174 | 0.032 → 0.027 |
| 7K 6★+, 40 | 0.767 → 0.780 | 0.300 → 0.308 | 0.169 → 0.159 | 0.050 → 0.043 |

Tried without a held-out gain, so not used: more chords in 4K speed mode, 1/4-beat minijacks from 6★ in 4K speed mode (`generator-bench --minijack-stars`; better on training songs only), a larger rhythm model (64 hidden units, 6 passes: held-out 0.862, the same as 32 units), a 7K LoRA trained on twice the hard 7K maps (worse than plain V32 on every measure), and fewer shape repeats for repeated rhythms (`--repeat-scale 0.3` matches the ranked maps' repetition but moved the pattern mix away on most 7K songs).

On songs neither model saw (every third song held out), from the balanced style with onset rhythm to auto style with learned rhythm:

| Held-out songs | Star error | Rhythm F1 | Skill-mix distance | Dirt (ranked maps) |
|---|---|---|---|---|
| 4K, 40 songs | 0.52 → **0.03**★ | 0.73 → **0.81** | 0.53 → **0.39** | 92 → 202 (185) |
| 7K, 20 songs | 0.03 → 0.04★ | 0.70 → **0.83** | 0.38 → **0.37** | 49 → **30** (48) |

The 4K dirt rise is the chordjack that the ranked maps have too (a quarter of their time); outside chordjack sections there are still no fast jacks. LN maps are left out of training: rice or LN is the mapper's choice, so the Long notes style stays yours to pick.

**High difficulty (6–12★).** The star slider goes to 12.5 (≈ 11★ in osu! today). The hardest ranked maps split into two families: dense streams / jumpstream / handstream, and chordjack. From 6★, auto style decides per song with the style model's song-wide chordjack probability (cutoff 0.39, chosen on training songs only): speed songs get *speed mode*, where intensity buys rows rather than chords (up to 4× the detected onsets, ~80% single notes like the ranked maps) and the grid adds 1/6 and 1/8 ticks (from 7.5★ down to 28 ms: 1/8 at 240 BPM). From 7.5★, speed mode may use 1/4-beat minijacks, which the hardest ranked streams contain; without them dense 1/8 runs in 4K have no free column. Below 7.5★ the charts stay jack-clean. On held-out 6★+ songs (30 4K, 27 7K) star error is 0.07–0.08★, rhythm F1 0.80 (4K) / 0.76 (7K) and skill-mix distance 0.44 / 0.31 — about the same as before these changes on average: 7–8★ 4K improved little, and 8★+ maps (rhythm F1 0.68) remain the hardest to match. The gain is in range and character: 8–11★ charts can now be speed charts instead of only chordjack. On 13 held-out 8–11★ songs (mostly 7K) star error is 0.035★, rhythm F1 0.77 and skill-mix distance 0.34.

**Benchmark.** `npx tsx scripts/bench/generator-bench.ts DATA_DIR` generates charts for songs that have ranked maps (e.g. from `data-fetch`), using the ranked map's key count, timing and star rating, and compares them: star error, rhythm F1 against the ranked rows, chord-size and skill-mix distance, dirt and pattern repetition. Against the earlier note-by-note generator, the pattern engine has 32% less dirt on 30 4K songs (134 → 91 per 1000 notes) and 40% less on 20 7K songs (106 → 64, the same as the ranked maps' 65) at the same rhythm F1 (0.75). With the style that matches each ranked map, the star error halves (0.42 → 0.20★) and the skill mix gets closer to the ranked maps (distance 0.49 → 0.38).

### Clean conversion (any keys, LN)

"Dirty" conversions are the usual complaint about converters: new fast jacks, one hand doing everything, LNs that release right before the next note. maniamap's converters measure that and avoid it. `convert` and `ln` print a **clean check** (per 1000 notes: fast jacks, jacks, hand overload, hand imbalance, short LNs, tight releases, off-grid releases, locked holds), and so does the editor's status bar.

- **Key conversion (`convert --keys M`, Tools tab):** every measure gets the cleanest *order-keeping* column mapping. A trill stays a trill and a roll stays a roll. Notes that would collide or create a fast jack are moved to the nearest clean column on the same hand. Hands are kept balanced over the whole map; the middle key of odd key counts counts for both hands. `--fill 0..1` adds chord notes when going up in keys (only on beats and half beats, never making a jack), and `--spread-jacks` breaks the source's jacks across the new columns. Tested on 371 ranked maps: 4K→7K and 7K→4K give 0 new fast jacks.
- **LN conversion (`ln`, Tools tab):** presets `light` (≈20% LN), `hybrid` (≈45%), `full` and `inverse` (≈80%), or set your own short/long ratios. Releases snap to the beat grid, keep a safe gap (≥ ¼ beat and ≥ 60 ms) before the next note in the column, holds are shortened when they would cover a fast run on the same hand, and existing LNs are kept.

### Difficulty: set the stars before generating

maniamap rates charts with **Star Rating Rebirth** by [Crz]sunnyxxy (2025), the algorithm behind the community "Sunny rework" of osu!mania star rating. It models jacks, cross-column movement, density and chords, unevenness and LN releases on a 1 ms grid, and works for every key count (the paper covers 1K–10K; 11K–18K use the same weight pattern). The implementation was written from the paper and compared with the reference program on 120 ranked maps: correlation 0.998, mean difference 0.14★. Next to it maniamap prints an estimate of the **current in-game osu! star rating** (fitted on the same maps, about ±0.3★).

- **Built-in auto-mapper:** `automap --stars X` (or **Target ★** in the editor's Auto-map tab). It picks a preset tier, moves up or down a tier if needed, bisects density, and for high targets raises intensity (more onsets, bigger chords, jumpstreams). Then it fine-tunes with `adjust`. The generator never makes fast jacks (≤ ¼ beat or 90 ms). Every song has a ceiling: a slow, calm song cannot become an 8★ 4K map cleanly, and maniamap says so instead of forcing it.
- **AI mapper:** `ai --stars X` takes the same scale, converts it to the osu! value the model was trained on, reports the star rating of the result, and with `--fit` adjusts it to the target (the editor does this by default).
- **Any map:** `adjust map.osu --stars X` (Tools → Difficulty). Going down, it removes the least important notes first: fine snaps before strong beats, chord extras before single notes, jacks and the hardest sections first, with hands kept balanced. Going up, it adds notes on beats and half beats and in 1/2–1/4 gaps, never a jack. `--allow-jacks` also allows ½-beat chord jacks when there is no other room.
- `sr map.osu` prints the rating, the osu! estimate and a graph of difficulty over time (`--rate 1.2` for rate changes, `--json` for scripts).

### AI mapper (Mapperatorinator)

maniamap can drive [Mapperatorinator](https://github.com/OliBomby/Mapperatorinator) (OliBomby, MIT), an AI trained on ranked osu! maps. It has an osu!mania model that supports 1K–18K. Install it once (about 1 GB of Python packages plus the 0.9 GB mania model):

```bash
sudo apt install git ffmpeg pipx && pipx install uv
```

```bash
scripts/setup-mapperatorinator.sh
```

```bash
maniamap ai-status
```

The setup script installs CPU-only PyTorch unless it finds an NVIDIA GPU. Pass `--cpu` to force the CPU build.

Then either:

- **Editor:** in `maniamap editor`, open **Auto-map** and pick **AI: Mapperatorinator**. Set the keys and target ★, and tick the style tags you want (osu! user tags such as `style/jumpstream`, `skillset/speedjack` or `style/LN release`). Set a range to regenerate only one section.
- **CLI:**

```bash
maniamap ai song.mp3 --keys 7 --stars 4 --tags style/jumpstream,skillset/streams -o song.7k-ai.osz
```

maniamap detects the BPM first and gives it to the model as timing, which makes generation much faster; use `--timing map.osu` for your own timing or `--ai-timing` to let the model time the song. After generation maniamap:

- removes overlapping notes
- reports the star rating of the result and, with `--fit` (on by default in the editor), adjusts it to the target
- sets the metadata
- adds `ai-generated mapperatorinator` to the tags
- runs its pattern analysis to report **whether the requested style tags actually appear** in the result

**No empty stretches on dense charts.** The model maps a song in 16.4-second windows, and each window has a budget of 2560 tokens. With Mapperatorinator's default window (lookback 0.5: re-read the previous 8.2 s of notes, keep the next 1.6 s), dense charts spend most of that budget re-reading notes, so some windows stop early and leave 4–6 seconds without notes while the music goes on. maniamap re-reads 3.3 s instead (lookback 0.2, as the model was trained) and keeps the same 1.6 s step (lookahead 0.7). On 6 held-out 7K songs at 6.9–10.3★, empty measures went from 6.5% to 0% (the densest song, ~45 notes/s: 11 of 39 measures empty → 0) and rhythm F1 from 0.89 to 0.92; the pattern mix moved a little further from the ranked maps (distance 0.08 → 0.20, mostly the densest song, whose old chart was half empty). Around 3★ it is about the same (F1 0.933 → 0.925, pattern-mix distance 0.38 → 0.31) and 30% faster. `--lookback 0.5 --lookahead 0.4` gives the old window. `npx tsx scripts/bench/gaps.ts DATA_DIR` counts empty and thin measures against the ranked maps.

Speed: on a CPU it takes several minutes (measured: about 6 minutes for a 1-minute song on 4 cores); an NVIDIA GPU is much faster. Please disclose AI use when you share a map, as Mapperatorinator asks.

### AI Advanced Settings

**AI Advanced Settings** in Studio (CLI: `maniamap ai … --advanced settings.json`) let you steer the AI's generation. Each control has its own scale, and every default leaves the pipeline exactly as it was. Code: `src/ai/advanced.ts`, `src/ai/cues.ts`, `src/ai/forcepatterns.ts`, `src/ai/advancedrun.ts`.

The settings act at three points:

1. **Before generation:** they change the model's sampling and descriptors.
2. **While choosing among candidates:** they set the scoring for Best of N, and optionally pick the best candidate per section.
3. **After generation:** they make careful, strength-scaled edits.

The order is: generation → Best of N → star fit → Advanced Settings. The settings come after the star fit, so the fit cannot undo them.

**What the song is read as (`cues.ts`, estimates from the mix).**

- **Sounds:** every attack, to the millisecond, with its stereo position.
- **Instrument group:**
  - drums: a noisy hit, a short low thump under 130 Hz, or air in the top band;
  - bass: another sound pitched under 250 Hz;
  - vocals: a pitched sound with vibrato;
  - melody: everything else that is pitched.
- **Pitch** and **timbre jump:** the change from the previous sound of the same group.
- **Loudness:** 100 ms frames in dB relative to the song's loudest moment. It is not normalised per section.
- **Breaks:** runs of two or more beats with no drum hit after a stretch with drums. Beats are counted from the chart's own red line.

**Controls.**

| control | before generation | scoring candidates (0–100 each) | after generation (only if not harder to play) |
| --- | --- | --- | --- |
| Instrument priority (drums, bass, vocals, melody; 0–2) | — | weights each sound in the sync score | which sounds notes snap to and get accents on |
| Onset precision (0–1) | top_p down to 0.75 (fewer stray notes) | match window 45 → 15 ms | moves a note to the grid tick nearest its sound when that tick is 3 ms or more closer (notes stay snapped); at 0.75+ clears up to 6% of notes that are on no sound |
| Timbre sensitivity | — | rows change size or move a third of the keyboard at strong timbre changes | two-note accent on the other hand at strong timbre changes |
| Melody following | — | lane steps follow pitch steps | single notes move toward the melody's direction |
| Sound Direction | — | rows of panned sounds sit on that side | single notes move to the sound's side (stereo only) |
| Break following | — | inside breaks, notes are on actual sounds | clears off-sound notes in breaks |
| Keystroke: chord weight (−1…1) | heavy asks for `style/chordstream`; light avoids chordjack and chordstream | chord-size preference | thins chords into a jack-free column, or adds a chord note on strong drum hits |
| Keystroke: jack tolerance (0…1, 0.5 as is) | ≤ 0.25 avoids `skillset/speedjack` | fast-jack penalty | breaks fast jacks |
| Keystroke: hand balance | — | hand-imbalance penalty | mirrors single notes from the busier hand |
| Expressiveness | ≥ 0.5 asks for `expression/high contrast` | density per 2 s follows loudness | thins quiet stretches (the song's bottom quarter, 6 dB under its median) |
| Model: temperature, top-p, CFG, timeshift bias | used as given and override the above | — | — |
| Pick the best candidate per section | — | each section (Audio Intelligence sections, else 16 s) takes its notes from the best candidate there | — |
| Force my patterns | — | — | see below |

Tags the settings ask for or avoid never override a tag you chose yourself.

**Safety checks on the edits.**

- Each edit is kept only if hand kinematics drop by at most 2 + 10 × the control's strength, and at most 2 fast jacks appear. Otherwise it is reported as "kept as generated".
- The grid snap never moves a note off the grid or across another note in its column.
- The result card shows:
  - the score before and after, per criterion;
  - the model changes;
  - the sounds heard, by group, and the breaks found;
  - every edit with its count.

**Force my patterns.** The AI keeps its rhythm: row times, chord sizes and holds. Every row's columns are placed again by the Quick rules pattern engine (`patternize.ts`), using your style card, pattern mix and style tags. Chord sizes follow the style's rules: chordjack rows get at least two notes, and in jumpstream the beat rows of fast runs become chords. The pattern classifier then checks each requested tag, before and after. Lane steering and hand balance are skipped, so they cannot move the forced patterns. Some tags are judged on rhythm, not columns: the classifier's `skillset/tech` comes from rhythm variety and gap changes, so forcing (which keeps the AI's rhythm) cannot change it. For such a tag the report says so and gives the share of rows with its column shapes (jumptrill, split trill, bracket, anchor, chord roll) before and after, which is what forcing does change. Rhythm is never invented to satisfy a tag. When a star target is set and forcing a thinner style (stream, tech) takes the chart more than 0.1★ under it, the patterns are forced again asking for the AI's own chord sizes, and the version closer to the target is kept; the report gives the stars before and after and says when chord sizes were kept. The requested-tag check shown at the end (CLI, Studio, Editor) runs on the final chart, after forcing, the star fit and the edits.

Example, on a user's 4K Expert+ AI chart at 7.15★ (local, not committed):

| style forced | requested tag before → after | notes | kinematics |
| --- | --- | --- | --- |
| stream | `skillset/streams` no → yes | 1,959 → 1,211 | 77.1 → 84.7 |
| jumpstream | yes → yes | 1,959 → 1,873 | 77.1 → 81.9 |
| tech | yes → yes | 1,959 → 1,861 | 77.1 → 79.2 |

**Why: two reports on one song.** A user's AI charts of one song did not follow the song's breaks, and the second was worse.

- **Breaks.** Measured against the song, the drums stop for two or more beats at 24 points. The first chart kept 2–3 notes a beat through them, about as many as before each stop, and only 66% of the notes in breaks were on a sound. The second chart was lower again: sync 69.7 → 61.7, expression 91.3 → 84.5, and more stars from fewer notes.
- **Why the model misses them.** V32 sees only about 3.3 s back, so it carries the density through.
- **`style/dump`.** The second request carried `style/dump` as a wanted tag, chosen in Style tags. That tag means notes on nearly every sound, and the user's choice took it off the ceiling's automatic avoid list.
- **The reference mapper.** For the first chart, Auto had picked a reference mapper by keys and stars only. The 12 charts of that mapper in the local corpus are all jumpstream or chordjack, so the chart came out chordjack although tech and streams were asked for.

**Fixes.**

- With *Break following 1* on the first chart, notes in breaks that are on no sound go: 83 notes. The break score rises from 77.3 to 96.8, and the grid snap moves 88 notes to the tick nearest their sound.
- `style/dump` is now sent only when *Allow overmapping* is on. Otherwise it goes to the avoid list, with a notice.
- Superseded: your settings are now followed strictly (see `src/ai/resolve.ts`). `style/dump` is sent as asked, with a warning when it goes past the song ceiling; the ceiling never lowers your Target ★; a CFG you type is sent as typed (0–5) with a warning when it is outside the stable range; fast jacks you turned off stay off in a Chordjack section.
- *Auto* no longer adds a reference mapper when you ask for a style (style card, style tags, pattern mix or forced patterns). It picks one only by keys and stars, so that mapper's style would override yours. Studio says so, and the CLI defaults the same way.

### More training data

`data-fetch` streams the public Hugging Face dataset [project-riz/osu-beatmaps](https://huggingface.co/datasets/project-riz/osu-beatmaps) (ranked and loved maps with their audio) and keeps only the osu!mania difficulties you ask for. It saves them as song folders that `lora-dataset` reads directly:

```bash
maniamap data-fetch -o ~/osu-data --keys 7 --stars 3-5 --ln 0-0.2 --max-maps 200
```

```bash
maniamap lora-dataset ~/osu-data -o ~/lora/7k-rice --keys 7 --convert-keys 7 --ln-aug hybrid
```

It can be stopped and continued (finished shards are remembered). `--convert-keys` and `--ln-aug` add cleanly converted copies of your maps as extra training data. The beatmaps are covered by the osu! Terms of Service: use them for personal research and training only, and do not redistribute them.

### Teach the AI a style with LoRA

A LoRA is a small add-on (a few MB) trained on top of Mapperatorinator's osu!mania model. Train one on 30–200 maps of one style: your own maps, a key count you care about (e.g. only 7K), or one pattern focus (LN, chordjack…). Generation then follows that style.

```bash
maniamap lora-dataset ~/osu/Songs/my-maps/ extra.osz -o ~/lora/my-style --keys 7
```

```bash
maniamap lora-train ~/lora/my-style --name my-style
```

```bash
maniamap ai song.mp3 --keys 7 --stars 4 --lora my-style --tags style/chordstream
```

In the editor, pick the LoRA under **Auto-map → AI → Style (LoRA)**. `maniamap lora-list` shows what you have.

- **`lora-dataset`:** collects the osu!mania difficulties from `.osz` files, folders and `.osu` files (each needs its audio). It gives every map a unique ID and computes star ratings at seven speeds with rosu-pp. It also tags every map with maniamap's pattern classifier (`style/jumpstream`, `style/LN release`…, the vocabulary Mapperatorinator understands); add your own tags with `--tags`. It writes the Mapperatorinator `mmrs` format (`metadata.parquet` + `data/`), so you don't need Mapperator or an osu! API key.
- **Quality gate (`lora-dataset --min-…`):** keeps only charts whose multi-metric scores meet your bars, so the LoRA learns from your best charts only. The scores are the ones `maniamap feel --batch-csv` writes (same columns and computation, `src/analysis/qualitygate.ts`):

  | option | score (0–100 unless noted) |
  | --- | --- |
  | `--min-feel` | Feel-Scoring (read-only playability model) |
  | `--min-align` | tournament / Ranked alignment |
  | `--min-kinematics`, `--min-flow` | hand kinematics and flow |
  | `--min-mod` | mod self-check (structure and sync) |
  | `--min-sync` | beat sync against the song's audio (needs ffmpeg) |
  | `--min-ranked-sim` | statistical similarity to Ranked charts of the key count |
  | `--min-msd`, `--max-msd` | MSD overall (difficulty range) |

  Pass `--scores scores.csv` to reuse a `feel <dir> --batch-csv scores.csv` run: charts are matched by set folder and `.osu` name (`Set/Hard.osu`, `Set.osz:Hard.osu`), and charts the CSV lacks are scored on the spot. The gate judges whole original charts and never changes a note; converted (`--convert-keys`) and LN (`--ln-aug`) copies are made only from charts that passed. A bar whose score was not measured (sync without audio, an empty CSV column) fails closed. Every decision, with the scores and reasons, goes to `DATASET_DIR/quality-report.csv`, and the gate and counts to `manifest.json`. `--dry-run` collects, gates and writes the report without the AI install.

  ```bash
  maniamap feel ~/osu-data --batch-csv ~/scores.csv
  maniamap lora-dataset ~/osu-data -o ~/lora/7k-clean --keys 7 --scores ~/scores.csv --min-feel 60 --min-align 70 --max-msd 30
  ```

- **`lora-train`:** runs Mapperatorinator's own LoRA trainer with osu!mania settings. It also registers your maps' tags with the model, so it learns *your* version of each tag; asking for the same tags at generation time pulls the style harder. The result goes to `~/.local/share/maniamap/loras/<name>`.
- **No GPU? Two ways:**
  - **Train on your CPU overnight:**

    ```bash
    maniamap lora-train ~/lora/my-style --name my-style --preset cpu
    ```

    This preset is chosen automatically when no NVIDIA GPU is found: batch 1, rank 16, 300 steps × 4 samples. It needs about 10 GB of RAM (batch 4 did not fit in 15 GB). Measured speed is about 21 s per sample on 4 cores, so roughly 7 hours on 4 cores and faster with more cores; the command prints an estimate for your machine. A usable LoRA is saved every 25 steps. **Ctrl+C keeps the latest one**, and the same command with `--resume` continues where it stopped.
  - **Train on a free cloud GPU (Kaggle or Google Colab):**

    ```bash
    maniamap lora-notebook ~/lora/my-style --name my-style
    ```

    This writes `my-style-dataset.zip` and `my-style-train.ipynb`. Import the notebook on Kaggle (Accelerator *GPU T4 x2* or *P100*, Internet on, upload the zip as input) or Colab (*T4 GPU* runtime), then *Run All*. Download `my-style-lora.zip` and install it:

    ```bash
    maniamap lora-import my-style-lora.zip --name my-style
    ```

    The notebook uses fp16 on T4/P100 GPUs (they lack bf16) and checkpoints every 25 steps; if a session ends, re-run the training cell with `--resume`.
- **With an NVIDIA GPU:** `--preset gpu` (batch 4, gradient accumulation 8, rank 64, 300 steps) is a starting point that has not been tuned on a GPU yet. If you run out of GPU memory, lower `--batch` and raise `--grad-acc`.
- Only train on maps you have the right to use, and disclose AI use when you share results.

### Ideas from the Mapping Guide: sound direction and contrast

Two tools from the *Mapping Guide* (Giant Steps, by Ninaye and Sunyata) are built into the quick-rules engine. Both were measured against ranked maps where that is possible:

- **Contrast (tension envelope).** The guide asks that important changes in the music show up as physical contrast, and that bigger changes get bigger contrast. Ranked maps do this: per measure, their density follows the song's loudness (r = 0.48 around 4★, 0.72–0.75 from 6★) more than its onsets. maniamap's rhythm model followed onsets and kept density too even at high stars (0.56× the ranked maps' spread between quiet and loud measures). Now the loudness around each grid tick (one measure, as a z-score within the song) shifts the rhythm model's choice, with a strength that rises from 0 at 3★ to 1.5 from 6★ (`contrast` in `src/automap/generate.ts`; 1.5 was tuned on training songs to match the ranked spread). On 12 held-out 7K songs at 6★+: the density contour's correlation with the ranked maps went from 0.40 to 0.59, the contrast from 0.56× to 0.95× of the ranked maps', skill-mix distance from 0.25 to 0.20 and star error from 0.15 to 0.11★, for a small rhythm F1 cost (0.778 → 0.767). Around 4★ the charts already had the ranked contrast and the full strength overshot it (1.45×) and cost rhythm F1 (0.815 → 0.785), which is why the strength ramps up. `npx tsx scripts/bench/contour.ts DATA_DIR` measures it; `generator-bench.ts --contrast X` tries a strength.
- **Sound direction.** The guide places sounds by where they are in the stereo mix (left speaker, left hand) rather than by pitch, falling back to pitch for mono or centred tracks. `--direction stereo` (Generate screen: *Advanced → Sound direction*) reads the stereo position of each onset (left vs right spectral flux), places it relative to the other sounds in the same phrase (two measures), lets a clear lean override the usual hand balance, and replays repeated shapes on the side the sound comes from. *Auto* (the default) uses stereo when the song's onsets are clearly panned (stereo width ≥ 0.1) and pitch otherwise. On a test track whose measures alternate between the left and right speaker, left measures average lane 2.3 and right ones 3.9 (of 0–6); with pitch, 3.1 and 2.8. Ranked maps cannot validate it: on 49 stereo 7K songs, ranked lane positions correlate with neither stereo position nor pitch (r = 0.007 for both), and these mixes are narrow (width 0.04–0.06), so *Auto* keeps pitch on them. Forcing stereo on them cost about 20% more dirt (one hand carries more) with no extra fast jacks. `scripts/bench/pan-evidence.ts` measures it. The AI engines place notes their own way and ignore this setting.

- **Contrast-aware star adjustment (all engines).** When maniamap adjusts a chart to the target stars (after AI, MuG or quick-rules generation, `adjust`, or the editor's *Adjust difficulty*), it used to thin the hardest sections first, which flattens the loud parts. With the song's audio it now also weighs the loudness: notes leave quiet parts first and join loud parts (`LOUDNESS_WEIGHT` in `src/tools/difficultyfit.ts`). Tested against human difficulty spreads (`scripts/bench/fit-bench.ts`: adjust a ranked difficulty to another ranked difficulty's stars in the same mapset and compare with what the mapper made). Making 19 high-star 7K maps easier: density contour r vs the human map 0.43 → 0.51, density follows loudness 0.40 → 0.55 (human maps 0.69), rhythm F1 vs the human map 0.831 → 0.826. On 17 mid-star pairs: 0.02 → 0.11 and −0.11 → 0.16 (human 0.36): before, easier versions were denser in quiet parts than loud ones; rhythm F1 0.444 → 0.416. Making maps harder: unchanged. `adjust` finds the map's audio next to it (or `--audio FILE`; `--no-contrast` turns it off).

Other ideas from the guide (dump, free snap, sound priority between layers) need source separation or timing beyond the beat grid, and are not built yet.

### The 7K default: which AI setup maps 7K best

A 7K-only LoRA, `mania-7k`, was trained on the CPU preset: 229 ranked 7K maps from 131 sets, 300 steps, about 7 hours. Five setups were then compared on held-out 7K songs: 30-second sections (the busiest part of the ranked map), the ranked map's timing and star target, and the song's own mappers excluded from the reference mapper. Rhythm F1 and pattern-mix distance are measured against the ranked map.

Around 3★ (6 songs from `real7k`, average target 3.26★):

| Setup | Star bias (raw) | Star error raw / adjusted | Rhythm F1 | Pattern-mix distance | s/song (CPU) |
|---|---|---|---|---|---|
| V32 | −0.89★ | 0.89 / 0.08 | 0.933 | 0.376 | 189 |
| V32 + reference mapper | −0.50★ | 0.54 / 0.07 | 0.928 | 0.343 | 199 |
| V32 + mania-7k LoRA + mapper | −0.58★ | 0.67 / 0.06 | 0.921 | 0.360 | 211 |
| V32 + mania-7k LoRA | −1.38★ | 1.38 / 0.03 | 0.902 | 0.462 | 174 |
| V32-mini + mapper | −0.53★ | 0.62 / 0.05 | **0.939** | **0.283** | **95** |

At 6.9–10.3★ (6 songs, each song's hardest 7K difficulty, none of them in the LoRA's training data, average target 8.29★):

| Setup | Star bias (raw) | Star error raw / adjusted | Rhythm F1 | Pattern-mix distance | Fast jacks | s/song (CPU) |
|---|---|---|---|---|---|---|
| **V32** | −0.06★ | **0.22 / 0.14** | **0.890** | **0.076** | **11.4** | 444 |
| V32 + mania-7k LoRA | −0.00★ | 0.28 / 0.13 | 0.889 | 0.173 | 18.6 | 461 |
| V32 + reference mapper | −0.01★ | 0.41 / 0.15 | 0.827 | 0.137 | 29.7 | 428 |
| V32 + mania-7k LoRA + mapper | +0.10★ | 0.38 / 0.13 | 0.875 | 0.127 | 21.0 | 445 |
| V32-mini + mapper | −0.20★ | 0.57 / 0.35 | 0.828 | 0.305 | 24.1 | 165 |

So the 7K default (`src/ai/defaults.ts`) is **plain V32, without a reference mapper**, chosen for 6★ and up. At high difficulty the reference mapper (the catalog picks Blocko for 7K 7–10★) pulls the charts away from the ranked maps and adds fast jacks; the mania-7k LoRA recovers part of that but not all, and on its own it matches plain V32's rhythm but moves the pattern mix away from the ranked maps (0.08 → 0.17). Around 3★ the mapper does help the pattern mix, and V32-mini + mapper would be the pick there. The model's star bias depends on the difficulty (−0.5 to −0.9★ around 3★, about 0 at 8★), so there is no fixed 7K difficulty boost: the star adjustment after generation brings every setup within 0.15★. `--mapper auto`, `--lora mania-7k` and `--model mini` override the default. Six songs per test is a small sample, so read the differences as tendencies. To repeat it: `scripts/bench/compare-ai.ts DATA_DIR --keys 7 --min-stars 6 --mapper auto --lora mania-7k`, then `scripts/bench/summarize-ai.ts`.

The adapter is trained on ranked beatmaps, so it is for personal use only, like the maps themselves. Train your own copy with `maniamap lora-dataset` on 7K maps and `maniamap lora-train ... --name mania-7k`, or install a copy you have with `maniamap lora-import mania-7k-lora.zip --name mania-7k`.

**Best of N.** The same song gives quite different AI charts with different seeds, most of all in 4K. On 6 hard held-out 4K songs (5★+, 30-second sections, 3 seeds), the same section differed by 0.08 in rhythm F1 and 0.32 in skill-mix distance between its best and worst seed. One song went from F1 0.69 / skill-mix 0.81 with one seed to 0.98 / 0.02 with another. *Best of N* (`--candidates N`) runs the model N times with seeds 7919 apart and keeps the chart with the best quality score (`src/automap/quality.ts`). That score uses only what is known at generation time: star accuracy, rows on detected sounds, density against the music-energy curve, loud measures filled, cleanliness. Held-out results, measured on the charts as delivered, after the star adjustment (`scripts/bench/seed-rerank.ts --fit`):

| rhythm F1 / skill-mix distance / fast jacks | one seed | best of N by the score | best possible pick (best skill mix) |
|---|---|---|---|
| 4K 5★+, N = 3 | 0.933 / 0.459 / 89 | **0.948 / 0.328** / 91 | 0.960 / 0.305 / 81 |
| 6K 6–7★, N = 3 (4 songs) | 0.910 / 0.165 / 10.7 | **0.918 / 0.152** / 19.5 | 0.922 / 0.129 / 21.4 |
| 7K 6★+, N = 4 | 0.914 / 0.167 / 14.4 | 0.911 / 0.163 / **11.7** | 0.917 / 0.141 / 11.3 |
| 7K 2.3–4.3★, N = 3 | 0.912 / 0.307 / 0 | **0.920** / 0.307 / 0 | 0.905 / 0.247 / 0 |

The score finds most of what there is to gain in 4K, where seeds differ most, and a smaller part in 6K and 7K. On the same sections the ranked maps have 119 fast jacks (4K), 13 (6K), 2.8 (hard 7K) and 0 (mid 7K): in hard 6K the kept charts have more fast jacks than the ranked maps (only 4 held-out songs, so a tendency at most). It is off by default because each candidate is a full AI run.

**Select mode.** Use `maniamap ai song.mp3 --keys 7 --stars 4 --candidates 3 --seed 1 --select` or send `"select": true` to `POST /api/ai/jobs`. This works for a whole song or separately for each generated section. With no seed, select mode starts at seed 1 and logs `seed 1 (default)`. It measures the ordinary post-processing edits on a copy of each candidate and subtracts the weighted edit counts divided by the number of notes. The candidate log lists the `chartQuality` and penalty totals together. All penalty weights start at 1 and are untuned. The same-audio chord-count penalty requires the corresponding option.

The selected chart receives overlap and LN release fixes. Automatic lane changes, onset snapping at seams, and recurring-section rewrites are disabled. The star target contributes to candidate selection. An explicit `--fit` (API `"fit": true`) or an explicitly requested editing constraint can still change the picked chart and is logged. If audio analysis is unavailable, the requested candidates are ranked with the remaining score terms. Without `--select` or the API option, the existing rewrite pipeline runs.

Add `--critic v32` to the CLI command to score all candidates for a song or section in one Mapperatorinator process. The critic uses the generation settings for model stars, keys, descriptors, mapper, and year. Negative descriptors are passed only when generation uses them. It reads the original candidate charts and scores taps, hold starts, releases, and columns. Section scores include only tokens in the retained interval. The mean relative surprisal is subtracted with an untuned weight of 1 alongside the existing audio, star, playability, and rule scores.

Add `--shape-distance` to select mode to subtract the total-variation distance from the ranked shape mix, with an untuned weight of 1. All candidates for a song or section use the requested key count and target star range to look up the ranked mix. The lookup uses the nearest available bin when data is missing. An explicit `--mix stream=2,trill=1` enables the term and uses that mix after normalizing the weights to shares. API requests can set `"shapeDistance": true` or send a `shapeMix` object with the same weights. A candidate with no classified shapes has no shape distance. Each select-mode candidate log lists chart quality, rule penalties, the surprisal term, and the shape distance on one line.

For standalone JSON Lines output, use the Mapperatorinator Python environment and set `MAPPERATORINATOR_DIR` to the pinned checkout (`d31a634`). Each result includes `mean_surprisal` and `median_surprisal` in bits and `mean_relative_surprisal`. The example scores the half-open interval from 10 to 30 seconds.

```bash
python scripts/rerank/v32_score.py --audio song.mp3 --osu a.osu b.osu --keys 7 --difficulty 4 --start 10000 --end 30000
```

### Development

```bash
npm install
```

```bash
npm run dev
```

`npm run dev` serves the app with hot reload at http://127.0.0.1:5173. Also available: `npm test`, `npm run typecheck`, `npm run build`, and `npm run cli -- <command>` (runs the CLI from source). `node scripts/e2e/studio-smoke.mjs` drives the Generate screen in Chromium against a running `maniamap editor --port 4190`, and `node scripts/e2e/editor-timing.mjs http://127.0.0.1:4191 --keys 1,4,18` the editor's timing workflow (detect, cancel, apply, undo, range auto-map across a tempo change with presets and target stars, export and re-open) against `maniamap editor --port 4191` (both need Playwright; not run in CI).

### Long notes from the audio

When a quick-rules chart gets long notes (the *Long notes* slider, `--ln`), `src/automap/longnotes.ts` decides which notes become long and where each ends, with a model trained on 127 ranked LN maps (`scripts/bench/train-ln-model.ts`, split by beatmap set id):

- **Which notes:** does the sound stay up after the note (loudness over the next ¼ to 2 beats), how tonal it is (spectral flatness: a held voice or synth is tonal, hats and cymbals are noise), how much room there is before the next note, and drum-like cues at the head. The most likely notes, as many as the slider asks for, become long.
- **Where it ends:** candidate ends on the ¼ and ⅛ grid (never closer than ⅛ beat to the next note in the column), scored by beat position, length, whether another note sits on that row and whether a new sound starts there.

Tested on 25 held-out ranked LN maps turned into short notes (`scripts/bench/ln-bench.ts --heldout-id`): the right notes made long F1 0.48 → **0.67**, ends within ¼ beat of the ranked end 38% → **70%** (within ⅛ beat 29% → 48%), median end error 0.25 → 0.13 beats. The *LN* style keeps its rule-based conversion presets.

### Tempo detection

The auto-mapper, the Generate screen and the Timing tab detect one constant BPM and its offset. Before generating, maniamap hands this beat grid to the AI model too, so it decides whether an AI map is on beat.

1. **Candidates.** The beat pulse in the low and mid bands gives a first tempo (hi-hats can't fake a double tempo). Its relatives ×⅔, ×3⁄2, ×½, ×2, ×¾ and ×4⁄3 become candidates, each refined to 0.01 BPM.
2. **Learned choice.** A small model (`src/automap/tempomodel.ts`, trained by `scripts/bench/train-tempo-model.ts` on 248 ranked songs and 34 synthetic drum tracks) picks the candidate. Its features: how the pulse and the detected onsets sit on the candidate's beats and its ½, ¼, ⅓ and ⅙ subdivisions, the backbeat, the most common note spacing and a tempo prior. A tempo at ⅔ of the real one puts the real beats on ⅓s, and the model learned to reject that.
3. **Offset.** The best grid phase on the onset envelope; a second model chooses between it and the phase half a beat away (snare body and loudness rises sit on beats; trained by `scripts/bench/train-phase-model.ts`). Then the grid moves by the median distance of the detected onsets near its beats.
4. **Where mappers put the note.** Mappers time a note to the start of the attack, which comes before the spectral-flux peak the detector finds: on 80 ranked songs the mapped rows sat 24 ms and the ranked grid 26.5 ms before the detected ones, in compressed and original mp3 audio alike. Onsets and the offset are moved 25 ms earlier (`MAP_LEAD_MS`). The browser decodes audio with the same timing as ffmpeg (0.0 ms difference).

On 70 held-out ranked songs (`npx tsx scripts/bench/audio-bench.ts DATA_DIR --heldout-id`, set ids the models never saw; `--baseline` is the method before):

| | Before | Now |
|---|---|---|
| Exact BPM | 61% | **79%** |
| ⅔ / 3:2 tempo errors | 8 | **0** |
| Offset error (exact BPM), median | 32 ms | **6 ms** |
| Offset within 10 ms | 0 of 43 | **40 of 55** |
| Usable grid (exact BPM, offset within 25 ms) | 13% | **73%** |

Most remaining misses are octave choices (13 of 70: double or half the ranked BPM, which still lines up with the beats; use **BPM ×2 / ÷2**) and songs whose ranked BPM is a convention the audio doesn't show. Onsets match the rows mappers placed with F1 0.76–0.80 (it was 0.31 with the 25 ms delay). **Tempo changes.** About a fifth of ranked songs change tempo (a quarter of those with a 6★+ map). maniamap cuts the song into 16 s windows (4 s apart), finds the tempo and phase of each with the models above, and starts a new section where two windows in a row agree on a different BPM or a moved beat. Each section gets its own BPM and offset, and the red line goes on the beat that best splits the two grids. The sections are kept only if they fit the onsets at least 8% better than one BPM over the whole song (`src/automap/tempomap.ts`, tuned on training songs). Songs and clips under 60 s keep one BPM, and sections shorter than 12 s are merged away. On 30 held-out songs with tempo changes, ranked beats hit by the detected grid went from F1 0.568 to 0.588 (beat or half beat: 74% → 77%); it is cautious and split 8 of them. On 30 held-out steady songs it changed nothing that mattered (0.792 → 0.797). The detected sections go to the AI model and the quick-rules generator, the Generate screen lists them, and the editor shows them as a timing proposal to apply or cancel; editing the BPM by hand on the Generate screen goes back to one constant tempo. Limits: songs and clips under 60 s get one BPM (add the other red lines by hand), and gradual tempo drift is followed only in 12 s+ steps (*Check the grid against the audio* in the editor shows where). Red lines come out about 25 ms before the spectral-flux peak on purpose: that is where ranked mappers put the beat (`MAP_LEAD_MS`), so on synthetic click tracks, whose attack and peak coincide, they look 25 ms early. A dropped `.osz` keeps its own timing. `scripts/bench/timing-bench.ts --changes | --steady` measures it. `scripts/bench/odf-bench.ts` compares onset detectors (SuperFlux scored 0.794 against 0.779 for the current one, not worth retraining every model for) and `scripts/bench/phase-bench.ts` scores the offset with the ranked BPM given.

## How pattern classification works

`src/analysis/patterns.ts` (section patterns) + `src/analysis/chartStats.ts` (whole-map tags). Works for any key count.

**Vocabulary**, from the osu! wiki, Interlude (YAVSRG), Etterna MinaCalc and ManiaMapAnalyser:

| Core | 4K names | 5K+ names |
|---|---|---|
| Stream | stream, roll, trill, minitrill | same |
| Chordstream | jumpstream, handstream, quadstream, jumptrill, split trill | double stream, light / dense chordstream, brackets, chord roll, jumptrill |
| Jacks | jacks (minijacks), longjack (4+ in a column), chordjack | same |
| LN | inverse, LN coordination (holds while tapping, column lock), LN release (staggered releases), LN density (LN streams faster than 1/2), LN | same |

Each section also carries **tags**: one- or two-handed (trills), anchor columns, minijacks, longest jack, grace notes/flams, shields, reverse shields, column lock and complex snap (1/3- and 1/4-family snaps mixed).

**How it works:**

1. **Rows.** Notes at the same time form a row. Grace notes (a gap of ≤ 30 ms or ⅛ beat, with much larger gaps around it) are merged into chords, as MinaCalc's flam handling does.
2. **Row features.** Each row gets jack, trill (A B A B), a-b-a (minitrill), roll, chord roll, hand split (left/right half; the middle column of odd key counts can go to either hand), held LNs, column lock, inverse, isolated releases, shields and snap.
3. **Windows and rules.** Each 8-row window is labelled by rules in priority order: LN → slow → jacks → trills → rolls → chord size. Each row takes the label of the most uniform window that contains it, which keeps boundaries sharp.
4. **Sections.** Smoothing produces sections with speed (`1/4 @ 180`), NPS and tags.
5. **Map summary.**
   - **Category:** Interlude style, e.g. `Jumpstream/Handstream`, `Chordjack Hybrid`, `Stream Tech`.
   - **Tournament slot:** RC / HB / LN / SV.
   - **Suggested osu! user tags with reasons:** the tag rules are ported from [Columnist](https://github.com/Kominaru/columnist), whose rules and statistics were checked against osu! user-tag votes on about 5,300 ranked diffs (see `THIRD_PARTY_NOTICES.md`).

`examples/pattern-demo-4k.osu` (`npx tsx examples/make-demo.ts`) contains one section of each 4K pattern and is a regression test.

**Accuracy note:** Columnist measured that hand rules like these are clearly worse than small models trained on the same statistics (e.g. jumpstream AP 0.53 rule vs 0.71 learned). The statistics in `chartStats.ts` are a ready feature set for training such a model on Columnist's public labels (`release/data/labels.csv`, CC BY 4.0).

## Shape analysis, pattern mix and key layouts

**Why a second analysis.** The pattern classifier above names passages by their dominant feature, and in 7K that is mostly chord density: 52% of ranked 7K time comes out as "light / dense chordstream", and jumptrills, split trills and brackets almost never appear. `src/analysis/shapes.ts` looks at how rows follow one another, whatever their size:

- **Alternation:** rows i, i+2 share a column, rows i+1, i+3 share a column, and the two groups never meet. Named by geometry: single notes = trill; one group nested inside the other (outer pair / inner pair) = split trill; interleaved (1-3-5 / 2-4-6) = bracket; otherwise = jumptrill; one side always the same single column = anchor.
- **Rolls and chord stairs:** centres moving one way (4 rows for rolls; 3 rows of equal adjacent blocks for stairs). **Anchors:** a column on rows i, i+2, i+4 and not between. **Jacks / chordjacks:** a column shared with the previous row within half a beat. **Slow:** nothing within half a beat.
- **Dimensions:** lane movement, direction changes, both-hand rows, hand alternation, adjacent and symmetric chords, jacks, column balance, repeated shapes, grace notes, snaps.

The result screen ("Shapes & movement") and `maniamap info` show both. `scripts/bench/shape-bench.ts validate` checks recognition against the generator's own figures, `compare` compares ranked and generated charts, `defaults` writes the ranked mix per key count and star range (`src/analysis/shapedefaults.ts`).

**Coherent figures.** The pattern engine chooses a family per beat group; by default each row keeps the chord size the rhythm stage planned and only borrows the figure's columns, which does not read as the figure. With coherent figures (`PlaceOptions.coherent`; on whenever a shape mix is set) a trill side is played whole, chord stairs move by their own width with at least 3 positions, brackets are interleaved pairs, jumptrills are one block per hand (at most 2 notes each), and the rows between anchor notes keep off the anchor column.

**Pattern mix.** `AutoMapOptions.shapeMix` (target shares per shape) sets the family weights (`shapeFamilyWeights`); under a mix anchors may appear in fast passages and accidental jacks cost more the less chordjack is asked for. The shares that come out depend on the music, so `calibrateShapeMix` generates, measures the shapes and corrects the weights (up to 3 rounds); `generateBestOf` also weighs each candidate's distance to the mix. The AI engine has no shape controls: `mixToAiTags` sends the closest style tags. `autoShapes` (section by section, from `shapemodel.ts`) stays off: no model predicted shapes better than the key/star average (docs/research.md).

**Key layouts** (`AutoMapOptions.layout`, `layoutsFor(keys)`): `middle-left` / `middle-right` give an odd key count's middle column to a hand for hand balancing and chord splitting; `scratch` (8K) is a 7K chart in columns 2–8 plus sparse scratch notes on the strongest low-band hits at least a beat apart, `SpecialStyle: 1`, with the star search run on the 7K part; `coop` (even key counts from 8K) is two half-width charts at the target stars side by side, and the report gives each player's stars.

## Editor controls

| Key | Action |
|---|---|
| Space | play / pause |
| Wheel, ↑ ↓ | move one snap (Shift ×4); Ctrl+wheel or + / − zoom (also the Zoom slider in the toolbar, remembered per browser) |
| `[` `]` | snap divisor |
| 1 / 2 / 3 | select / note / hold mode |
| Left click / drag | place note; in hold mode, drag to set the LN length; drag a note to move the selection |
| Right click | delete note (or the whole selection) |
| Ctrl+A/C/X/V, Ctrl+H, Del | select all, copy, cut, paste at the current time, mirror the selection, delete |
| Ctrl+Z / Ctrl+Y | undo / redo |
| Tab | live mapping: press the column keys while the song plays (hold for an LN). Change the key layout on the *Keys* tab. While regeneration candidates are shown: the next candidate |
| T | on the *Timing* tab: tap BPM; elsewhere: edit the target tension curve (drag a point, double-click adds, Del removes) |
| G | with a range set: regenerate it with auv1 (*Lens* tab); Enter adopts the shown candidate, Esc discards (or cancels a running request) |
| Ctrl+S | save .osu |

The map is autosaved to the browser's localStorage. The audio is not saved, so reopen it after a reload.

## Project layout

```
src/core/beatmap.ts      .osu v14 parser/writer (lossless round trip), column <-> x for any key count
src/core/timing.ts       red/green lines, snapping, grid ticks, SV lookup
src/core/midi.ts         standard MIDI files: parts, notes in ms, regions
src/automap/sources.ts   where parts play: stems, MIDI alignment, the mix estimate (HPSS)
src/tools/annotations.ts found regions vs the mapper's annotations (records, corrections, saving)
src/automap/attacks.ts   attacks to the millisecond and what each sound is
src/automap/sounddriven.ts  sound-driven generation (weights, Sound Priority, direction, measured limits)
src/automap/songmap.ts   named song sections, Sound Priority suggestions
src/analysis/feel.ts     the Feel panel's measurements
src/analysis/tension.ts  chart tension per beat (auv1 label definition; independent of feel*)
src/analysis/lensformat.ts, strictjson.ts  maniamap.lens / maniamap.tension v1 files: strict reading, byte-stable writing
src/ui/lensstore.ts      Chart Lens / Tension Curve storage (IndexedDB) + built-in lenses in src/data/lenses/
src/ui/lenspanel.ts      Editor Lens tab: lens editing, tension curve, range regeneration with auv1
src/ai/auv1.ts, auv1server.ts, auv1bridge.ts  auv1 protocol (bars, events, range rule, mock), the /api/auv1/* routes and the serve.py process
src/ui/auv1client.ts     reads /api/auv1/* event streams (SSE over fetch)
src/tools/sv.ts, judge.ts, osr.ts  scroll velocity edits, osu!mania judging, replay files
src/ui/compose.ts, timingdesign.ts  the Compose / Timing & SV / Design & Replay workspaces
src/ai/separation.ts     voice/background separation bridge (Demucs, installed separately); scripts/sep/separate.py
src/tools/transforms.ts  all map tools (pure functions: Beatmap -> new Beatmap)
src/analysis/patterns.ts pattern classifier (rows -> windows -> rules -> sections)
src/automap/analysis.ts  FFT, spectral flux, onsets, BPM/offset estimation (no dependencies)
src/automap/generate.ts  rule-based chart generator + difficulty presets
src/automap/target.ts    generate for a target star rating (tier + density/intensity search)
src/automap/patternize.ts  pattern engine + styles (families per beat, repetition, hands)
src/ui/studio.ts         Generate screen (song, keys, stars, styles, preview, report, mapset)
src/ui/worker.ts         background worker: analysis, generation, reports
src/ui/playfield.ts      falling-notes preview renderer
scripts/bench/           generator benchmark, style-model training, comparison with Mapperatorinator
src/automap/stylefeatures.ts, stylemodel.ts  per-measure features + the learned auto-style model
src/automap/rhythm.ts, rhythmmodel.ts        grid-tick features (1/4, 1/8, triplets) + the learned rhythm model
src/analysis/difficulty.ts  Star Rating Rebirth (any key count) + difficulty curve
src/tools/difficultyfit.ts  reach a target star rating by clean note removal / addition
src/tools/keyconvert.ts  clean key conversion (order-keeping mappings per measure + repair)
src/tools/lnconvert.ts   clean LN conversion (presets, grid releases, safe gaps)
src/tools/cleanliness.ts the "dirt" metrics used by the converters and the clean check
src/data/fetch.ts        streams osu!mania maps + audio from the project-riz dataset
src/ui/                  editor (canvas), audio clock, panels
src/ai/                  Mapperatorinator bridge (runner, style tags, post-processing, LoRA store)
src/lora/dataset.ts      builds Mapperatorinator mmrs datasets from your maps
src/lora/notebook.ts     Kaggle/Colab notebook + dataset zip, LoRA import
scripts/lora/            build_metadata.py (star ratings, parquet) + train_lora.py (mania LoRA training)
scripts/setup-mapperatorinator.sh  installs the AI mapper (Python 3.10 venv + model)
src/analysis/chartStats.ts  whole-chart statistics + osu! user-tag / slot rules (port of Columnist)
src/cli.ts               command-line tool (ffmpeg for decoding) + `editor` local server
install.sh               Debian/Ubuntu user install
install.ps1, install.cmd Windows user install (Start menu entry, maniamap.cmd on the user PATH)
test/                    vitest: round trip, every key pair 1..18, tempo detection (48 cases),
                         pattern rules, osu! developers' labelled chart (test/fixtures), performance,
                         clean conversion, star rating and difficulty targets
```

`npm test` runs the test suite and `npm run typecheck` runs the TypeScript compiler.

## Generation models for osu!mania (survey, November 2026)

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

## Drum hits against annotated data

How well do the attack detector (`attacks.ts`) and the kick/snare/hat/tom rules (`drumHit` in `musicmap.ts`) agree with human-annotated drums, and does a small learned classifier do better? `npx tsx scripts/bench/drum-bench.ts "<MDB Drums>/" --cache hits.json` measures it, `scripts/bench/train-drum-class.ts hits.json [--write]` fits and cross-validates the classifier.

**Data.** [MDB Drums](https://github.com/CarlSouthall/MDBDrums) (Southall et al., ISMIR 2017): 23 MedleyDB tracks (all "Music Delta" stems, rock, jazz, country, reggae, metal...), with a drum-only mix and the full mix per track and 7994 annotated onsets in 6 classes: KD 1539, SD 2654, HH 2639, CY 1002, TT 90, OT 70. Licence CC BY-NC-SA 4.0: research use only; the audio and annotations are never committed, the bench reads a local clone. Audio is decoded to 22.05 kHz stereo (as the app does) and analysed with the app's settings (`detect: 'both'`, `timeFrom: 'band'`, `timePoint: 'slope'`).

**Scoring.** A detected attack matches an annotation within 30 ms, one to one (closest pairs first). Onset P/R/F1 count every detection and annotation; timing error is detected minus annotated. Classes are scored on matched hits: KD, SD, HH, TT as kick, snare, hat, tom; cymbals (CY) count as "hat" (the app has no cymbal kind); OT is shown in the confusion but not scored. On the full mix every attack is classified, without the "is it a drum" gate of `partsFromMix`.

**Split.** Leave-one-track-out: each track is classified by a model fitted on the other 22 (both its versions held out together). Artists cannot be kept apart: all 23 tracks are from the same label. The L2 strength (0.01) was fixed before the runs; a `--balance` variant (class-weighted) was tried and was worse on the mix (46.6 % accuracy), so the default is unweighted.

### Onsets (same for rules and learned)

| audio | precision | recall | F1 | median abs error | p90 abs error | median signed error |
|---|---|---|---|---|---|---|
| drum-only | 87.8 % | 76.8 % | 81.9 % | 5.0 ms | 12.4 ms | -4.5 ms |
| full mix | 60.3 % | 71.3 % | 65.3 % | 5.2 ms | 19.6 ms | -3.4 ms |

Per track, drum-only F1 runs from 69 % (Grunge) to 88 % (Disco), mix F1 from 45 % (Country1) to 82 % (SpeedMetal). Detections come about 4 ms before the annotation. In the mix the precision drops because other instruments' attacks count as false positives.

### Classes (held-out tracks), 4 kinds, over matched KD/SD/HH/CY/TT hits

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

### Independent Strict Vibe Mapping v2 (`src/vibe/`)

To eliminate legacy coupling with `attacks.ts`, sample-rate-dependent fixed FFT lengths (`N = 1024/2048`), band-level premature LN cutoffs, and whole-mix panning bleed, `src/vibe/` implements a completely independent 7-stage strict pipeline (with legacy `src/automap/vibemapping.ts` kept intact for A/B comparison):

1. **Audio loading & stereo timebase (`SourceInfo`)**: Preserves original L/R channels and records SHA-256 hash, original & analysis sample rates, duration, decode/resample provenance, decode delay, and explicit offset.
2. **Sample-rate-invariant spectral analysis (`src/vibe/spectra.ts`)**: Window (`WIN_MS = 46.4 ms`) and hop (`HOP_MS = 5 ms`) are defined in milliseconds. Every FFT power bin is Parseval-normalized by `2 / (N * sum(w[i]^2))`, and energy is integrated over fixed Hz main-lobe half-widths (`±26 Hz`) capped at `min(10.5 kHz, 0.46 * rate)`. Onsets are refined to sub-millisecond precision using continuous-frequency 8 ms Hann heterodyning on top unmasked partials.
3. **Per-event detection, stereo demixing & tracking (`src/vibe/engine.ts`)**:
   - Detects new spectral energy on total L+R and on L and R channels independently (allowing same-pitch different-pan overlaps to trigger cleanly even when total L+R rises < 6 dB).
   - Suppresses vibrato/chorus jitter using moving-bin neighbors (`post < 0.85 * pre`) so stationary ringing harmonics never mask new neighboring pitches.
   - Estimates per-peak pan on already-occupied bins via amplitude-difference gain `max(0, sqrt(p) - sqrt(q))^2`, eliminating coherent cross-term pan bias (reducing `same pitch, other place` pan error from 0.40 in v1 to ≤ 0.01 in v2).
   - Groups spectral peaks per stereo pan using a bounded harmonic sieve (`n <= 12`, `|p / f0 - n| <= min(0.18, n * 0.032)`) preceded by a broadband inverse-participation-ratio guard (`nEff >= 7.5`, `top.e < 0.16 * remTotal`) so broadband percussive bursts (snares, hats, claps) stay intact as a single unpitched event rather than shattering into spurious harmonic slices.
   - Merges staggered harmonic partials (`1..4x` within 75 cents) emerging within the same attack window at the same pan, and upgrades pan estimates cleanly as the sliding window fills the onset body (achieving `F1 = 1.000`, `0` lane errors, and `panMax <= 0.002` across 22.05 / 44.1 / 48 kHz + mono + extended synthetic suites).
   - Tracks simultaneous same-pitch different-pan sounds via exact 2×2 non-negative stereo power demixing, detects same-pitch re-articulations (`restruck`) on active sounds (with 1 ms `.osu` boundary separation), and classifies acoustic termination into `decay`, `release`, `reverb-tail`, `restruck`, `taken-over`, or `audio-end`.
   - Distinguishes `mono`, `true-center`, `low-confidence`, and `off-center` stereo events explicitly, and enforces `LoopGuard` / `MAX_LIVE` / `MAX_CANDIDATES` safety bounds.
   - **Acoustic-artifact separation (beat nulls, strike partials).** Two partials a few Hz apart inside one ±26 Hz lobe (layered/detuned sub-bass, chorus unisons, closely spaced room modes) interfere: their summed power dips by 10–20 dB once per beat period, which used to end the hold at every null and re-open a new same-lane note on the next rise. Each dip is now measured on the sound's own tracked lobes: an interference null is a slow, symmetric V (10–90 % fall and rise each `>= 34 ms`, asymmetry `<= 2.6x`, neighbouring maxima within ±6 dB, dip `>= 6 dB`), whereas a new strike rises within one analysis window (~20 ms 10–90 %) after a slower decay. Pitched sounds that "end" are followed for up to 350 ms; if the energy returns as a beat-null V they are revived and held through. A post pass re-joins same-pitch/same-place pairs (and re-emerging upper harmonics of a still-sounding note) split at such a null. Below ~104 Hz pitch equality also accepts two estimates inside one tracked lobe (`|Δf| < 26 Hz`), since a 46.4 ms window cannot resolve them (75 cents at 47.6 Hz is only 2 Hz). Short (`<= 80 ms`) pitched components that start within 2.5 ms of, at the same pan as (`|Δpan| <= 0.05`), and at least 6 dB under a longer harmonic body, and that lie above `1.5 f0` off its harmonic series, are absorbed as inharmonic strike partials of that body. No beat grid, tempo, pattern prior, LN shortening or pan override is involved; holds are only ever extended to a measured continuation. Measured on `npx tsx scripts/bench/vibe-bench.ts artifacts` (`scripts/bench/vibe-artifacts.ts`).
4. **Extended musical analysis (`src/vibe/analysis.ts`)**: Purely descriptive read-only stage computing heuristic instrument/role labels with confidence, contrast-preserving dynamic floor/peak/range, and 4 s segment mood/energy with explicit uncertainty. Never mutates strict note timestamps, durations, or lanes.
5. **Strict sound-direction lane map & deterministic collision handling (`src/vibe/chart.ts`)**: Maps `[-1, 1]` evenly across `0 .. (K-1)` with documented fixed centre rules (`odd-middle-even-left` default, optional `odd-middle-even-right`). Collided events are logged in `trace.collisions` with blocking note/LN and `selectionRule = "earliest-start-then-lane-then-pan-then-id"`; no note is moved and no LN is shortened. Star Rating Rebirth is computed post-hoc as a readout only.
6. **Lossless `.osu` export, CLI (`maniamap vibe`), & round-trip verification (`verifyVibeExportRoundTrip`)**: Strictly separates acoustic analysis error from serialization/export error, verifying exact integer-ms match and zero shortened LNs across 1K–18K. Available headlessly via `maniamap vibe <song> --keys N [--rate 22050|44100|48000] [--hold-from 100] [--centre left|right] [--trace out.json] [-o out.osz|.osu]`.
7. **Compose Workbench synced comparison & diagnostics (`src/ui/compose.ts`, `previewtimeline.ts`)**: Synced playback/seek/loop between Strict v2, Previous Vibe v1, and Ranked/Instruments, onset/LN/lane diff view, musical analysis track, per-event inspector, and full `VibeTrace` JSON export.

**Hard independence guarantee:** Static tests in `test/vibe2.test.ts` verify `src/vibe/*` never imports `learnedlanes`, `lane-model.json`, `vibemapping`, `attacks`, `sounddriven`, `musicchart`, or `src/ai/*`.

### Standalone Mathematical Feel-Scoring Module (`src/analysis/feelmodel.ts`, `src/analysis/feel.ts`, `maniamap feel`)

Completely decoupled from strict Vibe Mapping and chart generation, `scoreFeel(map)` evaluates any 1K–18K chart standalone (and via CLI `maniamap feel <chart.osu|.osz> [--osr replay.osr] [--json]`):

- **Zero manual feel labels:** Derives objective rhythmic prominence ("strong/weak" weighting $w_i$) directly from inter-key intervals ($\Delta t$), local median IOI ratio, chord density, and rhythmic transitions.
- **Fine-grained biomechanical state model (1K–18K):** Assigns columns anatomically to 2 hands for `1K–10K` (dynamic lowest-fatigue hand assignment for odd-K center thumb) and 4 hands (`P1-L`, `P1-R`, `P2-L`, `P2-R` 2-player coop) for `11K–18K`, tracking 12 dimensionless features: same-finger jack strain with exponential recovery ($\tau = 240\text{ ms}$), micro-jack rate ($\Delta t < 95\text{ ms}$), anchor & burst-to-LN load, cross-hand alternation flow, adjacent-finger roll/trill fluidity, multi-K awkward stretches & 3+ same-hand chords, windowed hand imbalance, LN hold finger-independence interference, staggered LN release interference (12–75 ms same-hand offset), IOI-weighted transition smoothness, rhythmic coherence, and 95th-percentile peak fatigue spike.
- **4K vs. multi-K structural awareness:** Smooth tightness factor $\kappa(K) = (1 + \exp((K - 5.5)/1.2))^{-1}$ ($\kappa(4) \approx 0.78$, $\kappa(7) \approx 0.22$, $\kappa(10) \approx 0.02$) weights 4K jack/anchor/burst-to-LN tightness higher while weighting multi-K finger stretches and 3+ same-hand chords higher on 7K/10K+.
- **Single universal parameter vector (`FeelModelParams` in `src/analysis/feel-params.json`):** Trained from pure random initialization (`seed = 42`, zero manual labels, zero external weights) via self-supervised Bradley-Terry pairwise ranking (`scripts/bench/train-feel-model.ts`) across all 18 key counts (`1K–18K`, `540` built-in references plus optional real charts and `.osr` high-accuracy replay segments via `src/tools/osr.ts`) contrasting clean charts against 5 structure-corrupting negatives (`column-shuffle`, `micro-jack-inject`, `broken-alternation`, `staggered-ln`, `awkward-stretch`), strictly grouped by song/recording/mapper (held-out validation across `1K–18K`: `97.22%` pairwise accuracy over `504` pairs, `0.9253` ROC-AUC, byte-exact reproducible).
- **1K–18K playable chart generation ergonomics (`patternize.ts`, `sounddriven.ts`, `musicchart.ts`, `playabledraft.ts`, `phrasemotif.ts`, `learnedlanes.ts`):** All four non-strict playable generators use anatomical hand tracking (`2` hands for `1K–10K`, `4` hands for `11K–18K`), cross-hand balanced chord placement (preventing avoidable 3+ finger one-hand chords), multi-K finger-roll locality across `7K–18K`, 4-bar phrase style smoothing (`autoStyles`), even-K centre hand balancing in `forkPlayableDraft`, slot-aligned phrase motif reuse, alternating mirror symmetry, layered chorus augmentation, LN tail stagger cleanup (`alignLnReleases`), bounded bar-window beam refinement (`applyMotifSymmetry`), and generalized `2K–18K` human-ranked lane transitions (`learnedlanes.ts`, exact `4K`/`7K` tables + dimensionless O(K) generalization to `2K–18K`) while preserving stereo Sound Direction, melodic leaps, and 100% separation from Strict Vibe Mapping v2 (`src/vibe/*`).
- **Loop control (`src/automap/repetition.ts`):** a bar counts as a loop repeat when every row equals the row `lag` rows earlier (same columns, same spacing) for a lag of at most two bars; consecutive repeat bars that share a lag form one loop, so a 2-bar cycle whose shortest lag alternates (6 and 10 rows) is followed as one. A loop may play twice (`maxPlays`, 3 with `expression/repetition`); each later bar gets one lane permutation (all of them up to 6K; mirror, hand swap and per-hand reverse/rotate combinations from 7K) that differs from the bars around it and does not continue the loop. It changes columns only and is kept only without new fast jacks (under the chart's `jackMs`), hold overlaps, 3-note hands or (5K+) wider movement. Motif reuse stops after `MAX_CONSECUTIVE_REUSE` (3) replays in a row, so a reused motif forms one 4-bar phrase.
- **Tournament / Ranked alignment & pairwise preference toolkit (`src/analysis/tourneyalign.ts`, `src/analysis/ranked-reference.json`, `maniamap feel --align`, `scripts/bench/tourney-align.ts`):** Evaluates any 1K–18K chart read-only across 5 dimensions (`ergonomicFeel`, `motifConsistency`, `visualReadability`, `dynamicContrast`, `patternGrammar`) plus out-of-the-box `rankedSimilarity` against aggregate reference distributions measured on 577 real osu!mania Ranked/Approved/Loved charts (`4K–16K`, streamed from `project-riz/osu-beatmaps`, aggregate stats only), supports custom `--ref` mappool distribution matching (`compareDistributions`), exports 2-choice A/B comparison tasks (`--export-pairs` or in-editor Compose A/B bar), and fits deterministic Bradley-Terry alignment weights (`fitTourneyPreferenceWeights`) from lightweight pairwise labels. Held-out validation of `FeelModelParams` on those 577 real Ranked/Loved charts (zero song/mapper leaks) achieved **100.0%** pairwise accuracy on real 4K charts (`185` pairs, `0.9106` AUC) and **97.6%** on real Multi-K charts (`375` pairs, `0.8763` AUC).

- **Objective Hand Kinematics & 2K Cyclic Geometric Flow (`src/analysis/kinematics.ts`, `maniamap feel --kinematics`):** Pattern-name-agnostic analysis across `1K–18K` combining (1) dual absolute-ms + relative-IOI hand motion classification (`chord` / `slur` / `split`) with asymmetric left-vs-right interval strain on 2- and 3-note hand groups, (2) one-hand temporal clustering decomposing `>4`-note runs into atomic 2/3/4-note micro-components, (3) single-column quasi-linear clustering (`CV <= 0.24`, `R^2 >= 0.96`) for hidden anchors interleaved with other lanes, and (4) O(N·K) `2K`-replicated `K`-width cyclic sliding windows detecting linear (including wrap-around staircases), parabolic, logarithmic, and parallel (including split-edge / hollow-middle) geometric flows. Completely read-only and isolated from `src/vibe/*`.

### Loop & OOM Safety Guards (`src/core/guard.ts`) and Ranked SQL Corpus Track (`scripts/bench/prepare-lane-corpus.py`)

- `LoopGuard` enforces `maxIterations`, wall-clock `maxMs`, soft heap memory cap, and convergence guards across iterative search/refinement loops (`target.ts`, `ai/bestof.ts`, `sounddriven.ts`, `musicchart.ts`, `difficultyfit.ts`, `vibe/engine.ts`), always returning the best candidate found so far upon hitting a cap. `safeFoldBpm` and bounded guards also eliminate non-positive/NaN infinite-loop hazards in `analysis.ts`, `timingfix.ts`, `tempomap.ts`, `phrases.ts`, and `percussive.ts`.
- As a separate non-blocking track for the 3,000-chart Ranked lane corpus, `scripts/bench/prepare-lane-corpus.py` implements a character-level SQL state-machine parser handling `CREATE TABLE` schema mapping, single/double quotes, backslash and doubled-quote escapes, binary/hex literals (`0x...`, `X'...'`, `_binary '...'`), and structured rejection logging (`--rejected-log`, verified by `--self-test`).

### Part-by-Part (Section-by-Section) Generation & V32 Quality Fixes (`src/ai/sections.ts`, `src/ui/sectionpanel.ts`)

- **Section planning & musical breaks:** `planSections()` combines Audio Intelligence sections (`src/automap/audiofeatures.ts`), `SongCeilingProfile` per-section limits (`src/automap/songceiling.ts`), and detected drum breaks (`MusicCues.breaks` from `src/ai/cues.ts`), carving clear breaks (`>= max(2.2 s, 4 beats)`) into dedicated `Break / Rest` sections (0 notes) so Mapperatorinator V32 (whose lookback is ~3.3 s) rests cleanly where the music stops. Users can also freely split at the playhead, split/merge sections, add custom ranges, or type exact `m:ss` start/end times in Studio or via CLI `--sections` / `--sections-file`.
- **Specific pattern presets with live visual examples (`1K–18K`):** `SECTION_PATTERNS` defines 12 plain-English presets (`auto`, `stream`, `jumpstream`, `handstream`, `chordjack`, `tech`, `bursts`, `ln-hybrid`, `ln-full`, `ln-inverse`, `stamina`, `break`) mapped to validated `MANIA_DESCRIPTORS` tags, `STYLES`, and `ShapeMix` profiles, plus `buildPatternExample(presetId, keys)` rendered onto a HiDPI mini-playfield preview canvas in Studio.
- **Reference chart profiling & strict per-section constraints:** `analyzeReferenceChart()` / `settingsFromReference()` extract `XXY SR`, `MSD`, active NPS bounds, chord caps, LN share, shape mix, and valid V32 tags from any local `.osu`/`.osz` chart (never committed). `enforceSectionConstraints()` enforces optional strict `minNps`, `maxNps`, `minChord`, `maxChord`, `lnRatio`, and `allowJacks` exclusively inside `[t0, t1)` using jack-free, hand-balanced column selection across `1K–18K` (4-hand coop on `11K–18K`).
- **Single-section regeneration & clean seam stitching:** `stitchSections()` combines section slices or replaces one regenerated section inside an existing chart while preserving all other sections verbatim, trimming crossing LN tails with a safe release gap, removing seam overlaps, and re-homing unintentional cross-seam fast jacks without moving note timestamps.
- **V32 regression fixes:** Replaced invalid V32 descriptor names in `songceiling.ts`, removed automatic negative-only CFG (`cfg_scale = 1.5`) inflation on default V32 runs, replaced blind column-0 chord trimming with jack-aware hand-balanced selection, restricted automatic V32 ceiling post-trimming to kinematics-guarded `Calm` sections (`calmOnly: true`), and fixed LN hold transfer overlaps in `src/ai/forcepatterns.ts`.

### Pattern Reference Library, Section SV Dynamics & Post-Process Tracing (`src/analysis/patternlib.ts`, `src/ui/refpanel.ts`, `src/tools/sv.ts`)

- **Canonical arrangement handbook & local snippet DB (`1K–18K`):** `BUILTIN_PATTERN_LIBRARY` provides 24 synthetic, copyright-free osu!mania arrangement archetypes spanning Flow & Stream, Chord & Emphasis, Tech & Motifs, LN Architecture, and Good-vs-Bad modding contrasts, adapted automatically to any key count `1K–18K` (`adaptPatternToKeys`, including 4-hand co-op on `11K–18K`). Browser-local `IndexedDB` storage (`src/ui/refstore.ts`) lets mappers save Editor selections or import local `.osu`/`.osz` slices and JSON libraries without committing copyrighted charts.
- **Interactive SVG diagram & Web Audio audition:** `referencePatternSvg()` (`src/ui/svgviz.ts`) renders osu! snap-colored beat grids, hand zones, optional kinematic flow arrows, modding flaw highlights, and a live audition playhead driven by zero-asset Web Audio synth hitsounds (`src/ui/refaudition.ts`).
- **Direct Editor & Studio workflow:** `findSimilarReferences()` matches Editor selections by rhythm-grid cosine similarity, chord weight, and LN ratio; `insertReferenceAtCursor()` snaps and inserts cleanly with undo; `applyArrangementToSelection()` rearranges selected columns while keeping exact original timestamps and LN durations; and `applyReferencePatternToSection()` pins a reference's preset and validated V32 tags onto a Studio Part-by-Part section.
- **Section SV templates, sustain-aware LN tails, recurring-section continuity & post-process trace:** `applySectionSvTemplate()` (`src/tools/sv.ts`) generates restrained Ranked-readable green-line curves (`subtle-dynamics`, `climax-lift`, `drop-breath`) from Audio Intelligence sections; `alignLnTailsToHarmonicDecay()` (`src/automap/longnotes.ts`) trims LN tails that stretch into harmonic silence onto the 1/4-beat grid; `harmonizeRecurringSections()` (`src/ai/sections.ts`) links recurring musical clusters (`clusterId`, e.g. Chorus B1 → B2) with kinematics-guarded mirrored continuity; and `postprocessAiMap()` returns `trace: PostprocessStepTrace[]` auditing every applied, reverted, or skipped post-process step (surfaced in Studio's result card).

### Chart tension and Chart Lens files (`src/analysis/tension.ts`, `src/analysis/lensformat.ts`, `src/ui/lensstore.ts`)

- **Chart tension τ per beat:** `computeChartTension(map, keys)` measures, for every beat from the first head to the last head or release, the head rate in a window of one bar on each side of the beat (`NPS`), the share of chord heads, the share of jack heads (same lane within 180 ms), and long-note coverage, then normalizes by the chart's own 90th percentile: `τ = clip(raw / p90, 0, 1.5)` with 16 bins. Beats follow the red lines exactly as the beat-grid clock does (48 ticks per beat). The values match the auv1 training labels; `test/fixtures/tension-golden.json` is the shared check (tolerance 1e-9). It is a separate module from the Feel panel's measurements.
- **Chart Lens (`maniamap.lens` v1) and Tension Curve (`maniamap.tension` v1) files:** song-independent style presets (MIT) and per-song tension edits keyed by the audio SHA-256. Reading is strict: duplicate keys, unknown or missing fields, out-of-range values, a BOM, control characters, a `1.0` where an integer is required, or files over 64 KB are errors; nothing is rounded or corrected. Writing is byte-stable (sorted keys, 2-space indent, LF, integers without a decimal point) so the Python tools write the same bytes (`test/fixtures/lens-golden.json`). Built-in lenses are in `src/data/lenses/`; user lenses and curves stay in the browser's IndexedDB (`maniamap.lenses`, `maniamap.tension`).

### auv1 workbench in the Editor (`src/ui/lenspanel.ts`, `src/ai/auv1server.ts`)

- **Lens tab (Compose):** pick a built-in or saved lens, change Sound Priority, reference patterns (0–100% strength), articulation and the tension transform, then *Save* (built-ins stay read-only), *Import* / *Paste* / drop a `.lens.json`, *Export* / *Copy*. Only patterns you mark as your own are embedded in a lens; patterns from other charts are never written into it.
- **Reference chart:** *Reference .osu…* (next to the reference strength) picks a local chart whose style auv1 should follow. The browser reads it and sends its text as `ref.osu_text` with every generate / regenerate request; *Bars* (start inclusive, end exclusive, both or neither; neither means the first 16 bars) becomes `ref.bar_range`. No strength is sent, so serve.py uses the lens's reference strength × 2. It is never saved in the lens; *Clear* stops sending it, and without a chart no `ref` is sent. serve.py checks the reference (key count, bars, strength, empty section) and its error is shown as it is; on success the status line shows its `ref_applied`, `ref_strength`, `ref_dropped_bars` and `ref_style`.
- **Tension curve:** the waveform column shows the target curve (solid) and the chart's own tension (dotted, `src/analysis/tension.ts`). `T` edits the target; *From chart* starts it from the chart, one point per bar. Edits are part of undo and are saved per song (audio SHA-256) in the browser.
- **Range regeneration:** with a range set, `G` (or *Regenerate*) snaps the range to bars and asks auv1 for candidates. They appear as dashed outlines; `Tab` shows the next, `Enter` adopts one as a single undoable step (notes outside the range are checked to be unchanged), `Esc` discards or cancels. *Whole song* uses the same flow for the full chart.
- **Server:** `GET /api/auv1/status`, `POST /api/auv1/songs`, `/generate`, `/regenerate` (Server-Sent Events: `request`, `progress`, `song`, `candidate`, `done`, `error`) and `POST /api/auv1/cancel`. Requests are validated first, lens and tension texts with the strict file rules, and an optional `ref` (`osu_text`, `bar_range`, `strength` 0–3, no other fields) by shape; the `done` event carries the engine's `ref_*` fields. The engine is chosen from the environment when the first request arrives:
  - `MANIAMAP_AUV1_ROOT` (absolute path of the checkout that holds `experiments/auv1/serve.py`): the server starts `python -m experiments.auv1.serve` there once and keeps it running. Python is `MANIAMAP_AUV1_PYTHON` or that folder's `.venv`; `MANIAMAP_AUV1_PHASE_L`, `MANIAMAP_AUV1_PHASE_R`, `MANIAMAP_AUV1_AUDIO_CACHE` (absolute paths) and `MANIAMAP_AUV1_DEVICE` (`cpu` or `cuda`) become `--phase-l`, `--phase-r`, `--audio-cache` and `--device`. Requests and replies are frames on stdin/stdout: a 4-byte big-endian length, then UTF-8 JSON with `op` / `type` and a `request` id; events are base64 little-endian `Int32Array`s of `[time_ms, lane, release_ms or -1]` (`src/ai/auv1bridge.ts`). If the process exits, open requests fail with its exit code and last stderr lines.
  - `MANIAMAP_AUV1_MOCK=1`: a deterministic mock engine, so the workflow can be tested without a model (`scripts/e2e/editor-auv1.mjs`).
  - Neither: the status says `available: false` with the reason, and the tab shows it.

## Related projects worth studying

| Project | Why it's useful here |
|---|---|
| [ppy/osu](https://github.com/ppy/osu) (C#, MIT) | The reference: the osu!lazer mania editor, the beatmap decoder, the key-conversion rules (`ManiaBeatmapConverter`) and the star rating |
| [OliBomby/Mapperatorinator](https://github.com/OliBomby/Mapperatorinator) (Python, MIT) | A state-of-the-art AI mapper (spectrogram → transformer) for all modes, including mania. A good model to look at when replacing the rule-based generator |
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

## Roadmap ideas

- Variable-BPM detection (tempo tracking) and offset fine-tuning against the waveform
- Hitsound placement (whistle/finish/clap, custom samples)
- Difficulty per skillset (stream / jack / LN / technical), like Etterna's MSD
- Learned pattern classifier: label sections of ranked maps with the rule-based classifier, correct them by hand, train a small model on the row features
- SV tools (linear/exponential SV ramps, stutter, teleport)
- ML generator: train on ranked maps (beatmap dumps) or call Mapperatorinator, then fix the result with the existing tools
- Packaging as a desktop app (Tauri/Electron) for Debian (`.deb`) and Windows (`.msi`)
