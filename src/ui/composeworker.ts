/// <reference lib="webworker" />
/**
 * Background worker for the Compose tab: finding the song's attacks (seconds on a full song) and
 * sound-driven generation for a range, so the editor stays responsive.
 */
import { detectAttacks, type Attack } from '../automap/attacks';
import { generateSoundDriven, type SoundDrivenOptions } from '../automap/sounddriven';
import { writeOsu } from '../core/beatmap';

export type ComposeIn =
  | { id: number; type: 'attacks'; mono: Float32Array; rate: number; left?: Float32Array; right?: Float32Array; sensitivity: number }
  | { id: number; type: 'generate'; opts: SoundDrivenOptions; variants?: { name: string; patch: Partial<SoundDrivenOptions> }[] };

let attacks: Attack[] = [];
const post = (m: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = (e: MessageEvent<ComposeIn>) => {
  const m = e.data;
  try {
    if (m.type === 'attacks') {
      attacks = detectAttacks(m.mono, m.rate, { left: m.left, right: m.right, sensitivity: m.sensitivity, detect: 'both', timeFrom: 'band', timePoint: 'slope' });
      post({ id: m.id, ok: true, attacks });
    } else {
      if (!attacks.length) throw new Error('find the song\'s sounds first');
      const runs = m.variants?.length ? m.variants : [{ name: 'chart', patch: {} }];
      const out = runs.map((v) => {
        const r = generateSoundDriven(attacks, { ...m.opts, ...v.patch });
        return { name: v.name, osu: writeOsu(r.map), stars: r.stars, report: r.report };
      });
      post({ id: m.id, ok: true, results: out });
    }
  } catch (err) {
    post({ id: m.id, ok: false, error: (err as Error).message });
  }
};
