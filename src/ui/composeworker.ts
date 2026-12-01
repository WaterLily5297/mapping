/// <reference lib="webworker" />
/**
 * Background worker for the Compose tab: finding the song's attacks (seconds on a full song) and
 * sound-driven generation for a range, so the editor stays responsive.
 */
import { detectAttacks, type Attack } from '../automap/attacks';
import { generateSoundDriven, type SoundDrivenOptions } from '../automap/sounddriven';
import { writeOsu } from '../core/beatmap';
import { buildMusicMap, type MusicMap, type PartInput } from '../automap/musicmap';
import { generateFromMusic, type MusicChartOptions } from '../automap/musicchart';
import { generateStrict, type StrictOptions, type StrictSource } from '../automap/strictaudio';

export type ComposeOptions = SoundDrivenOptions & Pick<MusicChartOptions, 'learnedLanes'>;

export type ComposeIn =
  | { id: number; type: 'attacks'; mono: Float32Array; rate: number; left?: Float32Array; right?: Float32Array; sensitivity: number }
  | { id: number; type: 'music'; parts: PartInput[] }
  | { id: number; type: 'generate'; instruments?: boolean; opts: ComposeOptions; variants?: { name: string; patch: Partial<ComposeOptions> }[] }
  /** strict audio: `audio` is sent when `key` (the sources and sensitivity) changes, then reused */
  | { id: number; type: 'strict'; key: string; audio?: Omit<StrictSource, 'attacks'>[]; sensitivity: number; opts: StrictOptions };

let attacks: Attack[] = [];
let music: MusicMap | null = null;
let strict: { key: string; sources: StrictSource[] } | null = null;
const post = (m: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<ComposeIn>) => {
  const m = e.data;
  try {
    if (m.type === 'attacks') {
      attacks = detectAttacks(m.mono, m.rate, { left: m.left, right: m.right, sensitivity: m.sensitivity, detect: 'both', timeFrom: 'band', timePoint: 'slope' });
      post({ id: m.id, ok: true, attacks });
    } else if (m.type === 'music') {
      music = buildMusicMap(m.parts);
      post({ id: m.id, ok: true, music });
    } else if (m.type === 'strict') {
      if (m.audio) strict = { key: m.key, sources: m.audio.map((a) => ({ ...a, attacks: detectAttacks(a.pcm, a.rate, { left: a.left, right: a.right, sensitivity: m.sensitivity, detect: 'both', timeFrom: 'band', timePoint: 'slope', requireRise: true }) })) };
      if (strict?.key !== m.key) { post({ id: m.id, ok: false, error: 'need-audio' }); return; }
      const r = generateStrict(strict.sources, m.opts);
      post({ id: m.id, ok: true, osu: writeOsu(r.map), stars: r.stars, report: r.report, collisions: r.collisions });
    } else {
      if (m.instruments && !music) throw new Error('analyse the instruments first');
      if (!m.instruments && !attacks.length) throw new Error('find the song\'s sounds first');
      const runs = m.variants?.length ? m.variants : [{ name: 'chart', patch: {} }];
      const out = runs.map((v) => {
        const opts = { ...m.opts, ...v.patch };
        if (m.instruments) {
          const r = generateFromMusic(music!, opts);
          return { name: v.name, osu: writeOsu(r.map), stars: r.stars, report: { ...r.report, directionKept: r.report.melodyDirectionKept, directionSteps: r.report.melodySteps } };
        }
        const r = generateSoundDriven(attacks, opts);
        return { name: v.name, osu: writeOsu(r.map), stars: r.stars, report: r.report };
      });
      post({ id: m.id, ok: true, results: out });
    }
  } catch (err) {
    post({ id: m.id, ok: false, error: (err as Error).message });
  }
};
