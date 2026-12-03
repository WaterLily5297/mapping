/// <reference lib="webworker" />
/**
 * Background worker for the Compose tab:
 * - legacy attack detection & sound-driven / instrument / Ranked generation
 * - Previous Vibe Mapping v1 (src/automap/vibemapping.ts) for A/B comparison
 * - New Independent Strict Vibe Mapping v2 (src/vibe/) with full event trace & export verification
 */
import { detectAttacks, type Attack } from '../automap/attacks';
import { generateSoundDriven, type SoundDrivenOptions } from '../automap/sounddriven';
import { writeOsu } from '../core/beatmap';
import { buildMusicMap, type MusicMap, type PartInput } from '../automap/musicmap';
import { generateFromMusic, type MusicChartOptions } from '../automap/musicchart';
import { generateVibe, VIBE_ATTACKS, type VibeOptions, type VibeSource } from '../automap/vibemapping';
import { findSounds, placeVibe, type FoundSounds, type VibeInput, type VibeSettings } from '../vibe';
import { rerankForTourneyAlignment } from '../analysis/tourneyalign';
import { extractCues } from '../ai/cues';

export type ComposeOptions = SoundDrivenOptions & Pick<MusicChartOptions, 'learnedLanes'>;

export type ComposeIn =
  | { id: number; type: 'attacks'; mono: Float32Array; rate: number; left?: Float32Array; right?: Float32Array; sensitivity: number }
  | { id: number; type: 'music'; parts: PartInput[] }
  /** the song's cues (drums / bass / vocals / melody) and drum breaks, for the Analysis tab */
  | { id: number; type: 'cues'; mono: Float32Array; rate: number; left?: Float32Array; right?: Float32Array; beatMs: number; beatOffsetMs: number }
  | { id: number; type: 'generate'; instruments?: boolean; alignRerank?: boolean; opts: ComposeOptions; variants?: { name: string; patch: Partial<ComposeOptions> }[] }
  /** Previous PR #15 Vibe Mapping v1 (kept intact for comparison) */
  | { id: number; type: 'vibe'; key: string; audio?: Omit<VibeSource, 'attacks'>[]; sensitivity: number; opts: VibeOptions }
  /** New Independent Strict Vibe Mapping v2: `inputs` sent when `key` changes, then reused across key counts */
  | { id: number; type: 'vibe2'; key: string; inputs?: VibeInput[]; endDropDb?: number; opts: Partial<VibeSettings> & { keys: number } };

let attacks: Attack[] = [];
let music: MusicMap | null = null;
let vibe: { key: string; sources: VibeSource[] } | null = null;
let vibe2: { key: string; found: FoundSounds } | null = null;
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
    } else if (m.type === 'cues') {
      const r = extractCues(m.mono, m.rate, { left: m.left, right: m.right, beatMs: m.beatMs, beatOffsetMs: m.beatOffsetMs, maxCues: 3000 });
      post({ id: m.id, ok: true, cues: { cues: r.cues, breaks: r.breaks, stereo: r.stereo } });
    } else if (m.type === 'vibe') {
      if (m.audio) vibe = { key: m.key, sources: m.audio.map((a) => ({ ...a, attacks: detectAttacks(a.pcm, a.rate, { left: a.left, right: a.right, sensitivity: m.sensitivity, ...VIBE_ATTACKS }) })) };
      if (vibe?.key !== m.key) { post({ id: m.id, ok: false, error: 'need-audio' }); return; }
      const r = generateVibe(vibe.sources, m.opts);
      post({ id: m.id, ok: true, osu: writeOsu(r.map), stars: r.stars, report: r.report, sounds: r.sounds });
    } else if (m.type === 'vibe2') {
      if (m.inputs) vibe2 = { key: m.key, found: findSounds(m.inputs, m.endDropDb ?? 10, { maxMs: m.opts.maxMs }) };
      if (vibe2?.key !== m.key) { post({ id: m.id, ok: false, error: 'need-audio' }); return; }
      const r = placeVibe(vibe2.found, m.opts);
      post({ id: m.id, ok: true, osu: r.osu, stars: r.trace.stars, trace: r.trace });
    } else {
      if (m.instruments && !music) throw new Error('analyse the instruments first');
      if (!m.instruments && !attacks.length) throw new Error('find the song\'s sounds first');
      const runOne = (name: string, patch: Partial<ComposeOptions>) => {
        const opts = { ...m.opts, ...patch };
        if (m.instruments) {
          const r = generateFromMusic(music!, opts);
          return { name, map: r.map, osu: writeOsu(r.map), stars: r.stars, report: { ...r.report, directionKept: r.report.melodyDirectionKept, directionSteps: r.report.melodySteps } };
        }
        const r = generateSoundDriven(attacks, opts);
        return { name, map: r.map, osu: writeOsu(r.map), stars: r.stars, report: r.report };
      };
      if (m.alignRerank && !m.variants?.length) {
        const bw = { attack: m.opts.weights?.attack ?? 1, timbre: m.opts.weights?.timbre ?? 1, voice: m.opts.weights?.voice ?? 1 };
        const pool = [
          runOne('as heard', {}),
          runOne('attack-led', { weights: { attack: bw.attack * 1.25, timbre: bw.timbre * 0.92, voice: bw.voice } }),
          runOne('melody-led', { weights: { attack: bw.attack * 0.92, timbre: bw.timbre * 1.08, voice: bw.voice * 1.25 } }),
        ];
        const ranked = rerankForTourneyAlignment(pool);
        const win = ranked.best;
        post({
          id: m.id,
          ok: true,
          results: [{
            name: `${win.name} (best of ${pool.length} · align ${ranked.report.alignmentScore.toFixed(1)}, kin ${ranked.report.kinematics.kinematicsScore.toFixed(1)})`,
            osu: win.osu,
            stars: win.stars,
            report: win.report,
          }],
        });
      } else {
        const runs = m.variants?.length ? m.variants : [{ name: 'chart', patch: {} }];
        const out = runs.map((v) => {
          const r = runOne(v.name, v.patch);
          return { name: r.name, osu: r.osu, stars: r.stars, report: r.report };
        });
        post({ id: m.id, ok: true, results: out });
      }
    }
  } catch (err) {
    post({ id: m.id, ok: false, error: (err as Error).message });
  }
};
