# maniamap

maniamap is a local osu!mania chart generator and editor for 1K to 18K. It analyses a song,
generates a chart at a chosen key count and star rating, and lets you edit, test-play and export
it as `.osu` or `.osz`. Everything runs on your own computer; nothing is uploaded.

![The Generate screen with a 7K chart, its preview and the difficulty readouts](docs/generate.png)

## Platforms

Linux (x64, tested on Debian and Ubuntu) and Windows 10/11 (x64). The app is a local web app that
opens in your browser; the command-line tool has the same functions. macOS is not supported.
Under WSL, use the Windows build.

## Install

The [Releases page](https://github.com/WaterLily5297/mapping/releases) has two kinds of package.

Desktop packages bundle their own Node.js and only need ffmpeg (and Git for the AI engine):

- Windows: `maniamap-<version>-windows-x64-setup.exe` (per-user install, no administrator
  rights) or the portable `...-windows-x64-desktop.zip`.
- Debian/Ubuntu: `sudo apt install ./maniamap_<version>_amd64.deb`, or the portable
  `...-linux-x64-desktop.tar.gz`.

See [docs/desktop-packages.md](docs/desktop-packages.md) for checksums and signatures.

The plain release archives and the source need Node.js 20 or newer:

```bash
# Debian / Ubuntu
sudo apt install nodejs npm ffmpeg git
git clone https://github.com/WaterLily5297/mapping.git maniamap && cd maniamap && ./install.sh
```

```powershell
# Windows
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg Git.Git
git clone https://github.com/WaterLily5297/mapping.git maniamap; cd maniamap; .\install.cmd
```

From a release archive, unpack it and run `./install.sh` (Linux) or `install.cmd` (Windows) in the
unpacked folder. Both install for the current user, add a menu entry and the `maniamap` command.
`./install.sh --uninstall` and `install.cmd -Uninstall` remove them.

`maniamap doctor` checks the installation and says how to fix anything missing.

## Usage

Start the app from the applications menu or with `maniamap editor`.

1. Generate: drop an audio file (or an `.osz`, which keeps its timing), check the detected BPM
   (×2 / ÷2), choose the key count, the star rating and the engine, then Generate.
2. Review: the preview plays the chart with the song; the readouts show the star rating, the
   skillset breakdown, the pattern mix and problems such as fast jacks or overlaps.
3. Edit: *Open in editor* for note editing, timing and SV, test play and key or LN conversion.
4. Export: *Download .osz* and drag the file onto osu!.

The same work from the command line:

```bash
maniamap automap song.mp3 --keys 7 --stars 5 -o song.osz   # AI engine if installed, else Quick rules
maniamap automap song.mp3 --keys 4 --stars 3 --engine sound -o song.osz
maniamap vibe song.mp3 --keys 7 -o song.osz                 # Vibe Mapping v2
maniamap adjust map.osu --stars 6                           # move a chart to a target star rating
maniamap convert map.osu --keys 7                           # key conversion
maniamap sr map.osu                                         # star rating and difficulty graph
maniamap help                                               # all commands and options
```

Please say that a chart was generated when you share it.

## Generation engines

| Engine | Key counts | Notes |
|---|---|---|
| Mapperatorinator V32 (and V32-mini) | 1K–18K | Default when installed. A pretrained model by OliBomby, installed with *Set up the AI* or `maniamap setup ai` (about 2 GB). Slow on a CPU; an NVIDIA GPU helps. Style LoRAs can be trained from your own charts in the Train tab. |
| MuG Diffusion | 4K | Optional (`maniamap setup mug`). Its weights and the charts it makes are for non-commercial use only. |
| Sound-driven | 1K–18K | Notes on the song's own attacks, lanes following stereo direction. Built in. |
| Quick rules | 1K–18K | Rule-based generator with small learned models for rhythm and style. Built in, generates in seconds; lower quality than V32. |
| Vibe Mapping v2 | 1K–18K | One note per detected sound, hold length from the sound, lane from stereo position; no beat grid or pattern rules. Editor Compose workspace and `maniamap vibe`. |

Experimental code that is not part of the released app lives in `experiments/` (V33, a
mania-only V32 configuration); none of it has a trained or verified result. The Editor's Lens tab
talks to an external auv1 research engine that is not included in this repository. See
[docs/research.md](docs/research.md).

## Documentation

- [docs/technical.md](docs/technical.md): engines, audio analysis, editor, CLI and development.
- [docs/research.md](docs/research.md): research questions, data, measured results and
  negative results.
- [CHANGELOG.md](CHANGELOG.md)
- [AGENTS.md](AGENTS.md): contribution and engineering rules.

## Licence

maniamap is MIT-licensed ([LICENSE](LICENSE)). Mapperatorinator, MuG Diffusion, Demucs, the
bundled fonts and the bundled note skin are separate works under their own licences; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Parts of this project were written with AI coding
assistants. osu! is a trademark of ppy Pty Ltd; maniamap is not affiliated with ppy.
