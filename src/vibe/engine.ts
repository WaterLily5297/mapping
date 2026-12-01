/**
 * Vibe Mapping v2: finding and following each sound of a recording, independent of the other
 * engines (no shared attack detector, no trained weights, no chart model).
 *
 * One pass over frames (spectra.ts: WIN_MS windows every HOP_MS, left and right):
 *
 * 1. New energy. A frame starting at s is compared with the frame ending at s (the window before
 *    it). A bin gained when it is at least 6 dB over the loudest bin within ±65 Hz before (a vibrato,
 *    a leaking neighbour or a spectrum widening as a sound stops is not new) and 10 dB over the
 *    bin's quiet level (a slow low percentile of its power: noise flicker is not new). Spectral peaks among those bins are the
 *    components of whatever started.
 * 2. Sounds in a frame. Peaks are grouped by stereo position (a gap of more than 0.25 between
 *    sorted positions separates sources), then, within a position, by harmonic relation (a sieve:
 *    the fundamental whose multiples, within 3%, explain most of the new energy). A harmonic group
 *    is one pitched sound; new energy no group explains (at least a quarter of it) is one unpitched
 *    sound (a hit, a breath, noise). Each is a candidate with an id.
 * 3. Joining. A sound's own start is seen in several frames while the window slides over it: a
 *    candidate at the same place (|Δx| < 0.15) sharing at least half its bins with a sound that
 *    started within one window joins that sound, and the reason is recorded. Nothing else joins:
 *    sounds close in time with other frequencies or another place stay apart.
 * 4. Start. On 8 ms windows every 0.5 ms around the first frame, the energy in the sound's own
 *    frequencies (its partials, or its band if unpitched): the start is the steepest rise.
 * 5. Following. Each sound is followed on its own bins, weighted by its own left/right shares, every
 *    frame. Pitched sounds move their bins with their pitch (a glide or vibrato), within a semitone
 *    a frame. A sound ends ('decay') where that energy (median of three frames) falls `endDropDb`
 *    under its strongest frame in its first 60 ms, or back to twice what its bins held before it.
 *    A new sound at the same place and pitch ends it ('restruck'). A new sound at nearly the same
 *    place (|Δx| < 0.5) takes its shared bins out of the follow; when what is left had under 20% of
 *    the sound's energy, the new sound took it over ('taken-over': the mix alone cannot tell them
 *    apart). A new sound elsewhere in the stereo field is told apart by the channel weights.
 * 6. Position. From the components' bins at the start: each bin at x = asin((R − L)/(R + L))·2/π
 *    (the equal-power pan law inverted), energy-weighted; where a bin already held another sound
 *    (a quarter of its energy), from what each channel gained instead. The confidence is the share
 *    of the sound's energy within ±0.15 of its position.
 */
import { analyzer, stopPoint, WIN_MS, HOP_MS, SHORT_WIN_MS, SHORT_HOP_MS, type Analyzer } from './spectra';
import type { Candidate, EndReason, SoundEvent, SourceInfo, Timbre } from './types';

export interface EngineSource { info: SourceInfo; left: Float32Array; right: Float32Array | null }
export interface EngineOptions { endDropDb?: number }

const GAIN_DB = 6, JOIN_PLACE = 0.15, SHARE_PLACE = 0.5, PAN_GAP = 0.25, HARM_TOL = 0.03, TAKEN_SHARE = 0.2;
const FAINT = 0.05, FAINT_DB = 13, SPREAD_HZ = 65, PEAK_MS = 60, END_FROM_MS = 20, GATE_DB = -50, RESTRIKE_CENTS = 50;

interface Comp { noise?: number; bins: number[]; peaks: { hz: number; e: number }[]; f0: number | null; clarity: number; l: number; r: number; x: number; conf: number; e: number; noisy: boolean; lo: number; hi: number }
interface Live {
  ev: SoundEvent;
  bins: Set<number>;
  binPeak: Map<number, number>;
  wl: number; wr: number;
  first: number; peak: number; pre: number;
  recent: number[]; prevE: number; prevT: number;
  f0: number | null; harmonics: number;
}

const xOf = (l: number, r: number) => (l + r > 0 ? (Math.asin(Math.max(-1, Math.min(1, (r - l) / (r + l)))) * 2) / Math.PI : 0);
const cents = (a: number, b: number) => 1200 * Math.abs(Math.log2(a / b));
const db = (x: number) => 10 * Math.log10(Math.max(x, 1e-30));

/** split new-energy peaks into sounds: by stereo position, then by harmonic relation */
function components(peaks: { bin: number; hz: number; e: number; l: number; r: number; x: number }[], a: Analyzer): Comp[] {
  const out: Comp[] = [];
  const byX = [...peaks].sort((p, q) => p.x - q.x);
  const groups: (typeof peaks)[] = [];
  for (const p of byX) { const g = groups[groups.length - 1]; if (g && p.x - g[g.length - 1].x <= PAN_GAP) g.push(p); else groups.push([p]); }
  for (const g of groups) {
    let left = [...g].sort((p, q) => q.e - p.e);
    const total = left.reduce((s, p) => s + p.e, 0);
    const make = (ps: typeof peaks, f0: number | null, clarity: number, noisy: boolean): Comp => {
      const l = ps.reduce((s, p) => s + p.l, 0), r = ps.reduce((s, p) => s + p.r, 0), e = l + r;
      const x = ps.reduce((s, p) => s + p.e * p.x, 0) / Math.max(e, 1e-30);
      const near = ps.filter((p) => Math.abs(p.x - x) <= 0.15).reduce((s, p) => s + p.e, 0);
      const bins = [...new Set(ps.flatMap((p) => (noisy ? [p.bin - 2, p.bin - 1, p.bin, p.bin + 1, p.bin + 2] : [p.bin - 1, p.bin, p.bin + 1])).filter((b) => b > 0 && b < a.bins))];
      const hz = ps.map((p) => p.hz);
      return { bins, peaks: ps.map((p) => ({ hz: p.hz, e: p.e })), f0, clarity, l: l / e, r: r / e, x, conf: near / e, e, noisy, lo: Math.min(...hz), hi: Math.max(...hz) };
    };
    // harmonic groups, strongest first
    while (left.length) {
      const top = left[0];
      let best: { f0: number; members: typeof peaks; e: number } | null = null;
      for (let h = 1; h <= 6; h++) {
        const f0 = top.hz / h;
        if (f0 < 35) break;
        const members = left.filter((p) => { const n = Math.round(p.hz / f0); return n >= 1 && n <= 24 && Math.abs(p.hz / (n * f0) - 1) <= HARM_TOL; });
        // a lower fundamental needs a peak at its first or second harmonic (else it only collects noise)
        if (h > 1 && !members.some((p) => Math.round(p.hz / f0) <= 2)) continue;
        const e = members.reduce((s, p) => s + p.e, 0);
        // a lower fundamental must explain clearly more (a subharmonic explains everything trivially)
        if (!best || e > best.e * 1.25) best = { f0, members, e };
      }
      if (!best) break;
      const members = best.members, f0 = best.f0;
      // a group needs two different harmonics, or one clearly dominant peak (peaks crowding one
      // harmonic are its spectrum spreading at the attack, not more partials)
      const orders = new Set(members.map((p) => Math.round(p.hz / f0)));
      if (orders.size >= 2 || top.e >= 0.3 * total) {
        out.push(make(members, best.f0, best.e / total, false));
        left = left.filter((p) => !members.includes(p));
      } else break;
    }
    const rest = left.reduce((s, p) => s + p.e, 0);
    // what no harmonic group explains: the attack noise of the strongest pitched sound at this place
    // when weaker than it (one sound, not two), else an unpitched sound of its own (a hit, a breath)
    const pitched = out.filter((c) => g.some((p) => c.peaks.some((q) => q.hz === p.hz))).sort((p, q) => q.e - p.e)[0];
    if (left.length && pitched && rest < pitched.e) {
      // recorded with the sound, not followed: its bins are the partials'
      pitched.peaks.push(...left.map((p) => ({ hz: p.hz, e: p.e })));
      pitched.noise = rest;
    } else if (left.length && rest >= 0.25 * total) out.push(make(left, null, 0, true));
  }
  // a component 13 dB or more under a stronger one at nearly the same place in the same frame is
  // that sound's attack spreading over the spectrum (recorded with it), not a sound of its own
  const kept = out.filter((c) => !out.some((d) => d !== c && d.e * FAINT >= c.e && Math.abs(d.x - c.x) < SHARE_PLACE));
  for (const c of out) if (!kept.includes(c)) {
    const host = kept.filter((d) => Math.abs(d.x - c.x) < SHARE_PLACE).sort((p, q) => q.e - p.e)[0];
    if (host) { host.peaks.push(...c.peaks); host.noise = (host.noise ?? 0) + c.e; }
  }
  return kept;
}

export function runEngine(src: EngineSource, o: EngineOptions = {}): { events: SoundEvent[]; candidates: Candidate[] } {
  const drop = o.endDropDb ?? 10;
  const rate = src.info.sampleRate, L = src.left, R = src.right ?? src.left;
  const a = analyzer(rate), hop = Math.max(1, Math.round((HOP_MS * rate) / 1000));
  const lag = Math.max(1, Math.round(WIN_MS / HOP_MS)), nFrames = Math.ceil(L.length / hop);
  const tOf = (f: number) => (f * hop * 1000) / rate;
  // loudest frame (time domain, Parseval: the half spectrum of a Hann frame holds about n/2 · Σ(xw)²)
  let maxE = 0;
  for (let s = 0; s < L.length; s += hop) { let e = 0; for (let i = s; i < Math.min(L.length, s + a.win); i += 2) e += L[i] * L[i] + R[i] * R[i]; maxE = Math.max(maxE, e * 2); }
  const scale = (a.n / 2) * 0.375; // Hann window: mean of w² is 3/8
  const eps = maxE * scale * 1e-10, gate = maxE * scale * 10 ** (GATE_DB / 10);
  // each bin's quiet level: follows its power down quickly and up slowly (time constant ~10 s), a
  // low percentile of what the bin holds; new energy must stand 10 dB over it (noise flickers less)
  const floor = new Float32Array(a.bins).fill(Infinity), spread = Math.max(1, Math.round(SPREAD_HZ / a.hzPerBin));
  const ringL: Float32Array[] = [], ringR: Float32Array[] = [];
  for (let i = 0; i <= lag; i++) { ringL.push(new Float32Array(a.bins)); ringR.push(new Float32Array(a.bins)); }
  const short = analyzer(rate, SHORT_WIN_MS), shortHop = (SHORT_HOP_MS * rate) / 1000;
  const live: Live[] = [], done: SoundEvent[] = [], candidates: Candidate[] = [];
  const u = stopPoint(10 ** (-drop / 10));
  let serial = 0;

  const startOf = (f: number, c: Comp): number => {
    // the steepest rise of the energy (linear: a log curve peaks its slope as the first edge enters
    // the window) in the sound's own frequencies, on 8 ms windows every 0.5 ms
    const t0 = tOf(f) - 5, t1 = tOf(f) + WIN_MS + 5, sbins = new Set<number>();
    for (const p of c.peaks) { const b = short.binOf(p.hz); sbins.add(b); if (c.noisy) { sbins.add(b - 1); sbins.add(b + 1); } }
    const curve: number[] = [], times: number[] = [], buf = new Float32Array(short.bins), bufR = new Float32Array(short.bins);
    for (let t = t0; t <= t1; t += SHORT_HOP_MS) {
      const s0 = Math.round((t * rate) / 1000 - short.win / 2);
      short.power(L, s0, buf); short.power(R, s0, bufR);
      let e = 0; for (const b of sbins) if (b > 0 && b < short.bins) e += c.l * buf[b] + c.r * bufR[b];
      curve.push(e); times.push(t);
    }
    let best = 0, bestSlope = -Infinity;
    for (let i = 2; i < curve.length - 2; i++) { const slope = (curve[i + 2] + curve[i + 1]) - (curve[i - 1] + curve[i - 2]); if (slope > bestSlope) { bestSlope = slope; best = i; } }
    void shortHop;
    return times[best] ?? tOf(f);
  };

  const finish = (lv: Live, endMs: number, reason: EndReason, by?: string) => {
    lv.ev.endMs = Math.max(lv.ev.startMs, endMs);
    lv.ev.endReason = reason;
    if (by) lv.ev.endedBy = by;
    done.push(lv.ev);
    live.splice(live.indexOf(lv), 1);
  };
  const energy = (lv: Live, PL: Float32Array, PR: Float32Array) => { let e = 0; for (const b of lv.bins) e += lv.wl * PL[b] + lv.wr * PR[b]; return e; };

  for (let f = 0; f < nFrames; f++) {
    const PL = ringL[f % (lag + 1)], PR = ringR[f % (lag + 1)];
    a.power(L, f * hop, PL); a.power(R, f * hop, PR);
    for (let b = 0; b < a.bins; b++) { const v = PL[b] + PR[b]; floor[b] = !Number.isFinite(floor[b]) ? v : v < floor[b] ? floor[b] + 0.1 * (v - floor[b]) : floor[b] + 0.0005 * (v - floor[b]); }
    const t = tOf(f);
    // ---- follow the sounds already sounding
    for (const lv of [...live]) {
      const e = energy(lv, PL, PR);
      if (t <= lv.ev.startMs + PEAK_MS) { lv.peak = Math.max(lv.peak, e); for (const b of lv.bins) lv.binPeak.set(b, Math.max(lv.binPeak.get(b) ?? 0, lv.wl * PL[b] + lv.wr * PR[b])); }
      if (lv.f0) {
        // move with the pitch: the strongest peak within a semitone of each of the first harmonics
        let num = 0, den = 0;
        for (let h = 1; h <= Math.min(3, lv.harmonics); h++) {
          const lo = a.binOf(lv.f0 * h * 2 ** (-1 / 12)), hi = a.binOf(lv.f0 * h * 2 ** (1 / 12));
          let bb = -1, bv = 0; for (let b = lo; b <= hi; b++) { const v = PL[b] + PR[b]; if (v > bv) { bv = v; bb = b; } }
          if (bb > 0) { num += (a.hzOf(bb) / h) * bv; den += bv; }
        }
        const nf = den > 0 ? num / den : lv.f0;
        if (den > 0 && cents(nf, lv.f0) > 30 && cents(nf, lv.f0) < 100) {
          const shift = nf / lv.f0;
          lv.bins = new Set([...lv.bins].map((b) => a.binOf(a.hzOf(b) * shift)).filter((b) => b > 0));
          lv.f0 = nf;
          (lv.ev.pitchTrack ??= []).push([+t.toFixed(1), +nf.toFixed(2)]);
        }
      }
      if (t < lv.ev.startMs + END_FROM_MS) continue;
      lv.recent.push(e); if (lv.recent.length > 3) lv.recent.shift();
      const med = [...lv.recent].sort((p, q) => p - q)[lv.recent.length >> 1];
      const floor = Math.max(lv.peak * 10 ** (-drop / 10), 2 * lv.pre);
      if (med < floor) {
        const fr = Number.isFinite(lv.prevE) && db(lv.prevE) > db(floor) ? (db(lv.prevE) - db(floor)) / (db(lv.prevE) - db(med)) : 1;
        const cross = Number.isFinite(lv.prevT) ? lv.prevT + fr * (t - lv.prevT) : t;
        finish(lv, cross + u * WIN_MS - HOP_MS, 'decay');
        continue;
      }
      lv.prevE = med; lv.prevT = t;
    }
    if (f < lag) continue;
    // ---- what is new in this frame
    const QL = ringL[(f - lag) % (lag + 1)], QR = ringR[(f - lag) % (lag + 1)];
    const peaks: { bin: number; hz: number; e: number; l: number; r: number; x: number }[] = [];
    const gained = (b: number) => {
      // against the loudest bin within ±SPREAD_HZ before: a vibrato, a leaking neighbour, or a
      // sound's spectrum widening as it stops is not new
      const post = PL[b] + PR[b];
      let pre = 0; for (let k = Math.max(0, b - spread); k <= Math.min(a.bins - 1, b + spread); k++) pre = Math.max(pre, QL[k] + QR[k]);
      const g = post - (QL[b] + QR[b]);
      if (post < 10 ** (GAIN_DB / 10) * (pre + eps) || g < 10 * floor[b]) return 0;
      // where the energy around it (±5 spreads) is falling, a sound is stopping and its spectrum
      // widening: not new
      let near = 0, nearPre = 0;
      for (let k = Math.max(0, b - 5 * spread); k <= Math.min(a.bins - 1, b + 5 * spread); k++) { near += PL[k] + PR[k]; nearPre += QL[k] + QR[k]; }
      return near >= nearPre ? g : 0;
    };
    let newE = 0;
    for (let b = 2; b < a.bins - 2; b++) {
      const g = gained(b);
      if (!g) continue;
      newE += g;
      const v = PL[b] + PR[b];
      if (v < PL[b - 1] + PR[b - 1] || v < PL[b + 1] + PR[b + 1]) continue;
      // the peak's frequency (parabolic on log power) and its stereo balance
      const y0 = db(PL[b - 1] + PR[b - 1]), y1 = db(v), y2 = db(PL[b + 1] + PR[b + 1]), den = y0 - 2 * y1 + y2;
      const hz = a.hzOf(b + (den < 0 ? (0.5 * (y0 - y2)) / den : 0));
      let l = 0, r = 0, e = 0;
      for (let k = b - 1; k <= b + 1; k++) {
        const gk = gained(k) || (k === b ? g : 0);
        if (!gk) continue;
        const held = QL[k] + QR[k] >= 0.25 * (PL[k] + PR[k]);
        const gl = Math.max(0, PL[k] - QL[k]), gr = Math.max(0, PR[k] - QR[k]);
        const [bl, br] = held && gl + gr > 0 ? [gl, gr] : [PL[k], PR[k]];
        l += (gk * bl) / (bl + br || 1); r += (gk * br) / (bl + br || 1); e += gk;
      }
      peaks.push({ bin: b, hz, e, l, r, x: xOf(l, r) });
    }
    if (!peaks.length || newE < gate) continue;
    for (const c of components(peaks, a)) {
      if (c.e < gate * 0.5) continue;
      const cid = `c${f}-${candidates.length}`;
      candidates.push({ id: cid, detector: c.noisy ? 'new-energy:unpitched' : 'new-energy:harmonic', timeMs: +t.toFixed(1), hzLo: +c.lo.toFixed(1), hzHi: +c.hi.toFixed(1), strengthDb: +(db(c.e) - db(gate)).toFixed(1) });
      // the same start seen again while the window slides over it
      const same = live.find((lv) => t - lv.ev.startMs <= WIN_MS + 10 && Math.abs(lv.ev.stereo.pan - c.x) < JOIN_PLACE && c.bins.filter((b) => lv.bins.has(b)).length >= 0.5 * c.bins.length);
      // a faint component near a sound that just started is that sound's attack seen in another frame
      const host = same ?? live.find((lv) => t - lv.ev.startMs <= WIN_MS + 10 && Math.abs(lv.ev.stereo.pan - c.x) < SHARE_PLACE && c.e < FAINT * lv.first);
      if (host && !same) {
        host.ev.candidates.push(cid);
        if (host.ev.joinedBecause.length < 4) host.ev.joinedBecause.push(`${cid}: 13 dB or more under it, nearby, within one window of its start (its attack)`);
        continue;
      }
      if (same) {
        same.ev.candidates.push(cid);
        if (same.ev.joinedBecause.length < 4) same.ev.joinedBecause.push(`${cid}: same place, ${Math.round((100 * c.bins.filter((b) => same.bins.has(b)).length) / c.bins.length)}% of its bins within one window of the start`);
        for (const b of c.bins) same.bins.add(b);
        continue;
      }
      const startMs = startOf(f, c), id = `${src.info.name}#${Math.round(startMs * 10)}-${c.f0 ? Math.round(c.f0) : 'n'}-${serial++}`;
      const pre = c.bins.reduce((s, b) => s + c.l * QL[b] + c.r * QR[b], 0);
      const timbre: Timbre = {
        brightnessHz: Math.round(c.peaks.reduce((s, p) => s + p.hz * p.e, 0) / c.e), noisiness: c.noisy ? 1 : +(1 - c.clarity).toFixed(2),
        harmonicity: +c.clarity.toFixed(2), attackMs: 0, decayDbPerS: 0, levelDb: +(db(c.e) - db(maxE * scale)).toFixed(1),
      };
      const ev: SoundEvent = {
        id, source: src.info.name, startMs: +startMs.toFixed(2), endMs: startMs, endReason: 'audio-end',
        pitchHz: c.f0 ? +c.f0.toFixed(2) : null, pitchClarity: +c.clarity.toFixed(2), partialsHz: c.peaks.map((p) => +p.hz.toFixed(1)).slice(0, 24),
        timbre, instrument: { label: 'unknown', confidence: 0 },
        stereo: src.right ? { left: +c.l.toFixed(3), right: +c.r.toFixed(3), pan: +c.x.toFixed(3), confidence: +c.conf.toFixed(2), method: 'components' } : { left: 0.5, right: 0.5, pan: 0, confidence: 0, method: 'mono' },
        candidates: [cid], joinedBecause: [], lane: 0, status: 'written',
      };
      const lv: Live = { ev, bins: new Set(c.bins), binPeak: new Map(), wl: src.right ? c.l : 0.5, wr: src.right ? c.r : 0.5, first: 0, peak: 0, pre, recent: [], prevE: NaN, prevT: NaN, f0: c.f0, harmonics: c.peaks.length };
      lv.peak = energy(lv, PL, PR);
      for (const b of lv.bins) lv.binPeak.set(b, lv.wl * PL[b] + lv.wr * PR[b]);
      lv.first = lv.peak;
      // what the new sound does to the sounds already sounding
      for (const old of [...live]) {
        const dx = Math.abs(old.ev.stereo.pan - c.x);
        // struck again: same place, same pitch (or both unpitched), and its new energy is in the old sound's own bins
        const inOld = c.bins.filter((b) => old.bins.has(b)).length >= 0.5 * c.bins.length;
        const samePitch = old.f0 && c.f0 ? cents(old.f0, c.f0) < RESTRIKE_CENTS : !old.f0 && !c.f0;
        if (dx < JOIN_PLACE && samePitch && inOld) { finish(old, startMs, 'restruck', id); continue; }
        if (dx >= SHARE_PLACE) continue;
        const shared = c.bins.filter((b) => old.bins.has(b));
        if (!shared.length) continue;
        for (const b of shared) old.bins.delete(b);
        let leftPeak = 0; for (const b of old.bins) leftPeak += old.binPeak.get(b) ?? 0;
        let allPeak = 0; for (const v of old.binPeak.values()) allPeak += v;
        if (!old.bins.size || leftPeak < TAKEN_SHARE * allPeak) finish(old, startMs, 'taken-over', id);
        else { old.peak *= leftPeak / allPeak; old.recent = []; }
      }
      live.push(lv);
    }
  }
  for (const lv of [...live]) finish(lv, (L.length / rate) * 1000, 'audio-end');
  // timbre over the sound's life: time to its peak is not followed frame by frame here; decay from start to end
  for (const ev of done) {
    const dur = ev.endMs - ev.startMs;
    ev.timbre.decayDbPerS = ev.endReason === 'decay' && dur > 0 ? +(-drop / (dur / 1000)).toFixed(1) : 0;
  }
  done.sort((p, q) => p.startMs - q.startMs || (p.pitchHz ?? 0) - (q.pitchHz ?? 0));
  // a sound 13 dB or more under a louder one that starts within one window of it, at nearly the
  // same place, is that sound's attack seen apart (whichever was found first): recorded with it
  const kept = done.filter((e) => {
    const host = done.find((h) => h !== e && Math.abs(h.startMs - e.startMs) <= WIN_MS && Math.abs(h.stereo.pan - e.stereo.pan) < SHARE_PLACE && h.timbre.levelDb - e.timbre.levelDb >= FAINT_DB);
    if (!host) return true;
    host.candidates.push(...e.candidates);
    host.joinedBecause.push(`${e.candidates[0]}: ${(host.timbre.levelDb - e.timbre.levelDb).toFixed(0)} dB under it, ${Math.abs(host.startMs - e.startMs).toFixed(0)} ms from its start, nearby (its attack)`);
    return false;
  });
  return { events: kept, candidates };
}
