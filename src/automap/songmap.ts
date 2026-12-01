/**
 * The song's map for the Compose tab: sections with names, and suggested Sound Priority marks.
 *
 * Sections come from the music's self-similarity (sections.ts: novelty peaks between measures);
 * sections that sound alike share a letter (A, A', ...). Names are only a reading of the energy and
 * the order, for orientation, and the mapper can rename, move, split and join them:
 *   the first section, if quieter than the song's middle, is the Intro; the last, the Outro;
 *   the loudest quarter is Chorus (Drop when mostly percussive); the quietest middle ones, Break;
 *   the rest, Verse.
 *
 * Priority suggestions mark where the music asks for attention: the start of a section whose energy
 * jumps up (2 bars), a section much denser in sounds than the one before, and where the voice enters.
 * Each gets a focus from what dominates there (drums, melody, voice).
 */
import type { Analysis } from './analysis';
import { analyzeSections } from './sections';
import type { Attack } from './attacks';
import type { PriorityMark, PriorityFocus } from './sounddriven';
import { inFocus } from './sounddriven';

export interface SongSection { t0: number; t1: number; name: string; letter: string; energy: number }

export function songSections(a: Analysis, bpm: number, offset: number, durationMs: number, minBars = 8): SongSection[] {
  const sa = analyzeSections(a, bpm, offset, { minLen: minBars });
  if (!sa.starts.length) return [{ t0: 0, t1: durationMs, name: 'Song', letter: 'A', energy: 1 }];
  const at = (i: number) => (i < sa.starts.length ? sa.starts[i] : durationMs);
  const frames = (t0: number, t1: number) => { let s = 0, c = 0; for (let f = Math.floor(t0 / 1000 / a.frameDur); f < Math.min(a.rms.length, t1 / 1000 / a.frameDur); f++) { s += a.rms[f]; c++; } return c ? s / c : 0; };
  // the self-similarity hears which instruments play, not how loud: split also where the energy of
  // the next 2 bars jumps against the previous 2 (by 40%), at least 4 bars from another boundary
  const n = sa.starts.length;
  const barE = sa.starts.map((t, i) => frames(t, at(i + 1)));
  const bounds = new Set(sa.sections.map((s) => s.from));
  const labelAt = (i: number) => [...sa.sections].reverse().find((s) => s.from <= i)!.label;
  const extra = new Map<number, number>();
  for (let i = 2; i < n - 1; i++) {
    const before = (barE[i - 1] + barE[i - 2]) / 2, after = (barE[i] + barE[Math.min(n - 1, i + 1)]) / 2;
    const jump = Math.max(after, before) / Math.max(1e-9, Math.min(after, before));
    if (jump < 1.4 || [...bounds].some((b) => Math.abs(b - i) < minBars)) continue;
    bounds.add(i);
    extra.set(i, labelAt(i));
  }
  const starts = [...bounds].sort((x, y) => x - y);
  const secs = starts.map((b, i) => ({ t0: i === 0 ? 0 : at(b), t1: i === starts.length - 1 ? durationMs : at(starts[i + 1]), label: labelAt(b) }));
  // intensity: loudness and onset activity together (a sustained pad is loud but calm; hits are not)
  const fluxMean = (t0: number, t1: number) => { let x = 0, c = 0; for (let f = Math.floor(t0 / 1000 / a.frameDur); f < Math.min(a.flux.length, t1 / 1000 / a.frameDur); f++) { x += a.flux[f]; c++; } return c ? x / c : 0; };
  const rmsE = secs.map((s) => frames(s.t0, s.t1)), fluxE = secs.map((s) => fluxMean(s.t0, s.t1));
  const mr = Math.max(1e-9, ...rmsE), mf = Math.max(1e-9, ...fluxE);
  const energy = secs.map((_, i) => 0.5 * (rmsE[i] / mr) + 0.5 * (fluxE[i] / mf));
  const sorted = [...energy].sort((x, y) => x - y);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const mid = q(0.5), hi = q(0.75), lo = q(0.25);
  const perc = (s: { t0: number; t1: number }) => { let p = 0, c = 0; for (let f = Math.floor(s.t0 / 1000 / a.frameDur); f < Math.min(a.flux.length, s.t1 / 1000 / a.frameDur); f++) { p += a.bands[2][f]; c += a.bands[1][f] + 1e-6; } return p / c; };
  // alike parts share a letter: the same sound (label) at a similar energy (thirds of the loudest)
  const top = sorted[sorted.length - 1] || 1;
  const key = (i: number) => `${secs[i].label}:${Math.round((energy[i] / top) * 3)}`;
  const letters = new Map<string, number>();
  const seen = new Map<string, number>();
  return secs.map((s, i) => {
    const e = energy[i];
    let name = 'Verse';
    if (i === 0 && e < mid) name = 'Intro';
    else if (i === secs.length - 1 && e < mid && secs.length > 2) name = 'Outro';
    else if (e >= hi && secs.length > 2) name = perc(s) > 1.3 ? 'Drop' : 'Chorus';
    else if (e <= lo && i > 0 && i < secs.length - 1) name = 'Break';
    const k = key(i);
    if (!letters.has(k)) letters.set(k, letters.size);
    const rep = seen.get(k) ?? 0;
    seen.set(k, rep + 1);
    const letter = String.fromCharCode(65 + (letters.get(k)! % 26)) + "'".repeat(Math.min(rep, 3));
    return { t0: Math.round(s.t0), t1: Math.round(s.t1), name, letter, energy: +(e / (sorted[sorted.length - 1] || 1)).toFixed(2) };
  });
}

/** what dominates a span: voice (inside voice regions), drums, or melody */
export function dominantFocus(atk: Attack[], t0: number, t1: number, voice?: { t0: number; t1: number }[]): PriorityFocus {
  const inside = atk.filter((a) => a.time >= t0 && a.time <= t1);
  if (!inside.length) return 'any';
  const share = (f: PriorityFocus) => inside.filter((a) => inFocus(a, f, voice)).length / inside.length;
  if (voice?.length && voice.some((r) => r.t0 < t1 && r.t1 > t0) && share('voice') > 0.3) return 'voice';
  return share('drums') >= share('melody') ? 'drums' : 'melody';
}

export interface SuggestedMark extends PriorityMark { why: string }

export function suggestPriority(sections: SongSection[], atk: Attack[], beatMs: number, voice?: { t0: number; t1: number }[]): SuggestedMark[] {
  const out: SuggestedMark[] = [];
  const density = (s: SongSection) => atk.filter((a) => a.time >= s.t0 && a.time < s.t1).length / Math.max(1, (s.t1 - s.t0) / 1000);
  for (let i = 1; i < sections.length; i++) {
    const s = sections[i], p = sections[i - 1];
    const span = Math.min(s.t1, s.t0 + beatMs * 8);
    if (s.energy - p.energy >= 0.2) out.push({ t0: s.t0, t1: span, focus: dominantFocus(atk, s.t0, span, voice), strength: 1, why: `${s.name} ${s.letter}: the energy jumps up` });
    else if (density(s) >= density(p) * 1.5 && density(s) > 2) out.push({ t0: s.t0, t1: span, focus: dominantFocus(atk, s.t0, span, voice), strength: 0.7, why: `${s.name} ${s.letter}: many more sounds than before` });
  }
  for (const r of voice ?? []) {
    if (out.some((m) => Math.abs(m.t0 - r.t0) < beatMs * 4)) continue;
    out.push({ t0: r.t0, t1: Math.min(r.t1, r.t0 + beatMs * 8), focus: 'voice', strength: 0.7, why: 'the voice enters' });
  }
  return out.sort((x, y) => x.t0 - y.t0);
}
