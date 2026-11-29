/**
 * Style descriptors understood by Mapperatorinator's osu!mania model (V32, gamemode=3).
 * They are osu! user tags; the strings were checked against the model's tokenizer.json
 * (note: the model spells "style/LN mixed" with a trailing space).
 */
export interface Descriptor { tag: string; group: string; /** what it asks the model for, in a few words */ about: string }

export const MANIA_DESCRIPTORS: Descriptor[] = [
  { tag: 'style/jumpstream', group: 'Rice', about: 'streams with 2-note chords (jumps)' },
  { tag: 'style/handstream', group: 'Rice', about: 'streams with 3-note chords (hands)' },
  { tag: 'style/quadstream', group: 'Rice', about: 'streams with full-hand chords (quads)' },
  { tag: 'style/chordstream', group: 'Rice', about: 'streams built from chords; the usual 7K rice style' },
  { tag: 'style/chordjack', group: 'Rice', about: 'repeated chords in the same columns' },
  { tag: 'style/longjack', group: 'Rice', about: 'long runs of jacks in one column' },
  { tag: 'style/mixed rice', group: 'Rice', about: 'a bit of every rice pattern' },
  { tag: 'skillset/streams', group: 'Skillset', about: 'continuous fast note streams' },
  { tag: 'skillset/speedjack', group: 'Skillset', about: 'fast short jacks' },
  { tag: 'skillset/wristjack', group: 'Skillset', about: 'slower, heavy jacks that tire the wrist' },
  { tag: 'skillset/tech', group: 'Skillset', about: 'odd rhythms and awkward patterns' },
  { tag: 'skillset/reading', group: 'Skillset', about: 'hard to read: dense, irregular or with SV' },
  { tag: 'streams/stamina', group: 'Streams', about: 'long streams that test endurance' },
  { tag: 'streams/speed', group: 'Streams', about: 'short, very fast streams' },
  { tag: 'streams/bursts', group: 'Streams', about: 'short bursts of streams between calmer parts' },
  { tag: 'tech/complex snap', group: 'Tech', about: '1/3, 1/6, 1/8 and mixed snaps' },
  { tag: 'style/LN coordination', group: 'LN', about: 'tapping notes while holding long notes' },
  { tag: 'style/LN release', group: 'LN', about: 'releases that matter: on the beat, in patterns' },
  { tag: 'style/LN density', group: 'LN', about: 'many long notes at once' },
  { tag: 'gimmick/LN inverse', group: 'LN', about: 'inverse: long notes fill the gaps between taps' },
  { tag: 'style/LN mixed', group: 'LN', about: 'long notes mixed with rice' },
  { tag: 'style/generic hybrid', group: 'Hybrid', about: 'rice and long notes in balance' },
  { tag: 'tech/technical hybrid', group: 'Hybrid', about: 'hybrid with tricky long-note and rice interplay' },
  { tag: 'sliders/low sv', group: 'SV', about: 'slow-downs (lower scroll speed)' },
  { tag: 'sliders/high sv', group: 'SV', about: 'speed-ups (higher scroll speed)' },
  { tag: 'sliders/complex sv', group: 'SV', about: 'frequent, intricate scroll changes' },
  { tag: 'expression/simple', group: 'Expression', about: 'plain, easy to follow' },
  { tag: 'expression/repetition', group: 'Expression', about: 'patterns repeat with the music' },
  { tag: 'expression/progression', group: 'Expression', about: 'builds up through the song' },
  { tag: 'expression/high contrast', group: 'Expression', about: 'calm and intense parts far apart' },
  { tag: 'style/tiebreaker', group: 'Other', about: 'tournament tiebreaker: long and varied' },
  { tag: 'style/o2jam', group: 'Other', about: 'O2Jam-style charting' },
  { tag: 'style/dump', group: 'Other', about: 'notes on nearly every sound' },
];

const MODEL_SPELLING: Record<string, string> = { 'style/LN mixed': 'style/LN mixed ' };

/** Convert user-facing tags to the exact strings in the model vocabulary; unknown tags are rejected. */
export function toModelDescriptors(tags: string[]): string[] {
  const known = new Set(MANIA_DESCRIPTORS.map((d) => d.tag));
  for (const t of tags) {
    if (!known.has(t.trim())) throw new Error(`unknown style tag "${t}". Known: ${[...known].join(', ')}`);
  }
  return tags.map((t) => MODEL_SPELLING[t.trim()] ?? t.trim());
}
