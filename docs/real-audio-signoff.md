# Real-audio benchmark: human listening and playtest sign-off

The `real-audio` CI job (`scripts/bench/real-audio-bench.ts`) checks what a machine can check on
open-license recordings: pinned SHA-256 of every download, lossless `.osu` round trip, byte-identical
output from two independent runs, the loop guard, runtime and peak memory. It has **no ground truth**:
it cannot tell whether a written note is a sound a player hears. That needs a person, and this page is
the checklist for it. CI never ticks these boxes.

For event-level onset and release evaluation, use the separate [reviewed annotation workflow](vibe-annotation-evaluation.md).
It checks an existing Strict Vibe trace against independently reviewed labels. Positive-only labels
cannot produce precision or false-positive claims, and unfinished annotation drafts cannot be scored.

## Placement metric populations

Real-audio report and baseline schema version 2 replace the ambiguous `centredPct` field:

| Metric | Numerator / denominator |
|---|---|
| `eventCentredPct` | All centred detected events / all detected events |
| `writtenCentredPct` | Centred events successfully written / all successfully written events |
| `centredBlockedPct` | Centred blocked events / all centred detected events |

Raw counts accompany these percentages. Empty populations report 0, and out-of-range events stay in
the all-detected population. The old field divided all centred events by written events and could
exceed 100%; it must not be compared directly with any of these three rates. The placement report
does not decide whether a detected event is an audible sound.

## Recordings

All audio comes from the librosa example-data repository at a pinned commit and is downloaded at run
time; none of it is committed here. Only licences that allow redistribution and commercial use are
used; the non-commercial items in the same repository are excluded.

| id | title | artist | licence | origin |
|---|---|---|---|---|
| vibe-ace | Vibe Ace | Kevin MacLeod | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Free Music Archive](https://freemusicarchive.org/music/Kevin_MacLeod/Jazz_Sampler/Vibe_Ace) |
| lets-go-fishin | Let's Go Fishin' | Karissa Hobbs | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Free Music Archive](https://freemusicarchive.org/music/Karissa_Hobbs/Age_of_Flowers/09_Lets_Go_Fishin) |
| sugar-plum | Dance of the Sugar Plum Fairy (Tchaikovsky) | Kevin MacLeod | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Free Music Archive](https://freemusicarchive.org/music/Kevin_MacLeod/Classical_Sampler/Dance_of_the_Sugar_Plum_Fairy) |
| hungarian-dance-5 | Hungarian Dance No. 5 (Brahms), string orchestra | US Army Strings | [Public Domain Mark 1.0](https://creativecommons.org/publicdomain/mark/1.0/) | [Musopen](https://musopen.org/music/43805-hungarian-dance-no-5-in-f-sharp-minor-woo-1-string-orchestra-arr/) |
| solo-trumpet | Jazz Trumpet Loops Pack in F, part 06 | Mihai Sorohan | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Freesound](https://freesound.org/s/77711/) |
| drese-stems | Jesu geh voran (Drese), ChoraleBricks excerpt, 5 stems | Balke, Berndt, Müller; synth channels by Brian McFee | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | [ChoraleBricks](https://www.audiolabs-erlangen.de/resources/MIR/2025-ChoraleBricks) |

Source: <https://github.com/librosa/data>, commit `5285c94e33c74bbe97501f5c9fa95e5e2ce55d48`
(the exact files and hashes are in `scripts/bench/real-audio/manifest.json`).

## How to produce the charts to review

```sh
npx tsx scripts/bench/real-audio-bench.ts            # downloads to .cache/real-audio, prints the table
node dist/cli.mjs vibe .cache/real-audio/<file> --keys 7 --trace trace.json -o <id>.7k.vibe.osz
```

Open each `.osz` in the editor (Compose Workbench) or in osu!, with the trace loaded for the event
inspector.

## Sign-off record

Copy this block per release candidate. Leave a box unticked rather than guess.

```
Commit:            <sha>
Reviewer:          <name>
Date:              <yyyy-mm-dd>
Playback setup:    <headphones / speakers, osu! version or editor build>

Listening (Strict Vibe v2, 7K, 22.05 kHz)
  [ ] vibe-ace           every written note is an audible sound; no notes on reverb tails
  [ ] lets-go-fishin     dense master: collisions are real overlapping sounds, not one sound split
  [ ] sugar-plum         short celesta notes are single notes; pizzicato tails do not re-trigger
  [ ] hungarian-dance-5  bowed sustains are one hold each; detuned unisons are not split
  [ ] solo-trumpet       one note per played trumpet note (monophonic: no stacked duplicates)
  [ ] drese-stems        each stem's notes follow that instrument; stems do not double each other
  Notes on misses / false notes (time, track, what you heard):

Playtest (osu!mania)
  [ ] 4K and 7K charts of vibe-ace and lets-go-fishin load, play and finish without desync
  [ ] Hold ends feel like the sound's end (no early cuts, no over-long tails)
  [ ] No physically impossible patterns that come from duplicate events
  Accuracy / comments:

Verdict:  [ ] accept   [ ] accept with follow-ups   [ ] reject
```

Signed-off records are added below, newest first.

_No sign-off recorded yet._
