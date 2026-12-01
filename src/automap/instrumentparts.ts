/** Names shared by the local separation API and the audio-analysis callers. */
import type { Instrument } from './musicmap';

export const INSTRUMENT_PARTS = ['drums', 'bass', 'guitar', 'piano', 'vocals', 'other'] as const;
export type SeparationMode = 'voice' | 'all' | 'instruments';

export function instrumentName(name: string): Instrument {
  const text = name.toLowerCase();
  if (/vocal|voice|\bvox\b/.test(text)) return 'vocal';
  return (['drums', 'bass', 'guitar', 'piano', 'synth', 'pad'] as const).find((part) => text.includes(part))
    ?? (/\bdrum/.test(text) ? 'drums' : 'other');
}

export function separationMode(value: unknown): SeparationMode {
  return value === 'instruments' || value === 'all' ? value : 'voice';
}
