/**
 * Shared HiDPI Multi-Directional Audio Intelligence Visualizer (Studio + Editor).
 *
 * Renders 4 synchronized musical analysis tracks onto a single interactive canvas:
 *   1. 4-Band Frequency Energy (Sub/Bass, Low-Mid, Vocal-Mid, Brilliance/Air)
 *   2. Percussive Transients vs. Harmonic Sustains (LN vs. Rice indicator)
 *   3. Stereo Spatial Panning (L <-> C <-> R) & Width Field
 *   4. Timbral Novelty & Musical Section Mood Ribbon (Calm / Groove / Build / Climax)
 *
 * Strictly read-only and click-to-seek; never alters chart notes or Strict Vibe v2.
 */
import type { AudioProfile, SectionMood } from '../automap/audiofeatures';
import type { SongCeilingProfile } from '../automap/songceiling';
import { SIGNAL, COOL, BUILD } from './palette';

const MOOD_COLORS: Record<SectionMood, string> = {
  Calm: '#38bdf8',
  Groove: COOL,
  Build: BUILD,
  Climax: SIGNAL,
};

function fmtMmSs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function renderAudioChips(el: HTMLElement, profile: AudioProfile, ceiling?: SongCeilingProfile): void {
  const sm = profile.summary;
  const b = sm.bandShare;
  const sub = sm.subdivision;
  const chips: [string, string, boolean?][] = [
    ...(ceiling ? [
      [`${ceiling.genre}`, `${ceiling.similarArchetype} · Suggested: ${ceiling.recommendedStyle}`, true] as [string, string, boolean],
      [`Ceiling ≤ ${ceiling.recommendedMaxSr.toFixed(2)}★ (${ceiling.recommendedMaxMsd.toFixed(1)} MSD)`, `Expected natural ${ceiling.keys}K difficulty ceiling at ${ceiling.bpm} BPM (${ceiling.arcSummary})`, true] as [string, string, boolean],
    ] : []),
    [`Perc ${Math.round(sm.percussiveShare * 100)}% / Harm ${Math.round(sm.harmonicShare * 100)}%`, 'Percussive transients (drums/taps) vs harmonic sustains (melody/LNs)'],
    [`Bands ${Math.round(b.subBass * 100)}/${Math.round(b.lowMid * 100)}/${Math.round(b.vocalMid * 100)}/${Math.round(b.highAir * 100)}%`, 'Sub-bass / Low-mid / Vocal-mid / High-air spectral share'],
    [profile.hasStereo ? `Stereo ${Math.round(sm.stereoWidth * 100)}%` : 'Mono', 'Average Mid/Side stereo width'],
    [`Grid ${sub.dominant}`, `Subdivision shares: 1/2 ${Math.round(sub.halfBeat * 100)}%, 1/4 ${Math.round(sub.quarterBeat * 100)}%, 1/3 ${Math.round(sub.triplet * 100)}%, bursts ${Math.round(sub.fastBurst * 100)}%`],
    [`DR ${sm.dynamicRangeDb.toFixed(1)} dB`, 'Dynamic range between intense climax and calm parts'],
    [`Bright ${Math.round(sm.brightness * 100)}%`, 'Mean spectral brightness (centroid)'],
  ];
  el.replaceChildren(...chips.map(([text, title, accent]) => {
    const s = document.createElement('span');
    s.className = accent ? 'chip ceiling-chip' : 'chip';
    s.textContent = text;
    s.title = title;
    return s;
  }));
}

export function renderAudioSections(
  el: HTMLElement,
  profile: AudioProfile,
  onSeek: (ms: number) => void,
  ceiling?: SongCeilingProfile,
): void {
  const items = ceiling?.sections.length
    ? ceiling.sections.map((sc) => ({
      t0: sc.t0,
      t1: sc.t1,
      mood: sc.mood,
      text: `${sc.label} ≤${sc.maxSr.toFixed(1)}★`,
      title: `${sc.label} (${fmtMmSs(sc.t0)}–${fmtMmSs(sc.t1)}): ceiling ≤ ${sc.maxSr.toFixed(2)}★ XXY (${sc.maxMsd.toFixed(1)} MSD), max ${sc.maxNps.toFixed(1)} NPS, chord cap ${sc.maxChordSize} · transition: ${sc.relationToPrev}`,
    }))
    : profile.sections.map((sec) => ({
      t0: sec.t0,
      t1: sec.t1,
      mood: sec.mood,
      text: `${sec.mood} ${fmtMmSs(sec.t0)}`,
      title: `${sec.mood}: ${fmtMmSs(sec.t0)}–${fmtMmSs(sec.t1)} (energy ${Math.round(sec.energy * 100)}%, percussive ${Math.round(sec.percussive * 100)}%)`,
    }));
  el.replaceChildren(...items.map((sec) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'audio-sec-pill';
    const dot = document.createElement('i');
    dot.style.background = MOOD_COLORS[sec.mood];
    const lbl = document.createElement('span');
    lbl.textContent = sec.text;
    btn.append(dot, lbl);
    btn.title = sec.title;
    btn.addEventListener('click', () => onSeek(sec.t0));
    return btn;
  }));
}

export function drawAudioDashboard(
  canvas: HTMLCanvasElement,
  profile: AudioProfile,
  playheadMs = 0,
  ceiling?: SongCeilingProfile,
): void {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 320;
  const H = canvas.clientHeight || 168;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0e1118';
  ctx.fillRect(0, 0, W, H);

  const N = profile.bins;
  if (N < 2) return;
  const tr = profile.tracks;
  const xOf = (i: number) => (i / (N - 1)) * W;

  const rows = [
    { y: 2, h: Math.floor(H * 0.28), label: '4-BAND SPECTRUM (BASS / MID / VOCAL / AIR)' },
    { y: Math.floor(H * 0.30) + 2, h: Math.floor(H * 0.24), label: 'PERCUSSIVE (CORAL) vs HARMONIC (MINT)' },
    { y: Math.floor(H * 0.56) + 2, h: Math.floor(H * 0.22), label: profile.hasStereo ? 'STEREO PAN (L / C / R) & WIDTH' : 'BRIGHTNESS & ENERGY (MONO)' },
    { y: Math.floor(H * 0.80) + 2, h: Math.max(18, H - Math.floor(H * 0.80) - 4), label: ceiling ? 'NOVELTY & SECTION CEILINGS (★)' : 'NOVELTY & SECTIONS' },
  ];

  // Track dividers
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  for (let r = 1; r < rows.length; r++) {
    ctx.beginPath();
    ctx.moveTo(0, rows[r].y - 1.5);
    ctx.lineTo(W, rows[r].y - 1.5);
    ctx.stroke();
  }

  // Track 1: 4-Band stacked normalized area
  {
    const { y, h } = rows[0];
    const bands: [number[], string][] = [
      [tr.subBass, 'rgba(139, 92, 246, 0.72)'],
      [tr.lowMid, 'rgba(59, 130, 246, 0.68)'],
      [tr.vocalMid, 'rgba(34, 211, 238, 0.68)'],
      [tr.highAir, 'rgba(251, 191, 36, 0.65)'],
    ];
    const acc = new Float32Array(N);
    const totals = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      totals[i] = Math.max(0.001, tr.subBass[i] + tr.lowMid[i] + tr.vocalMid[i] + tr.highAir[i]);
    }
    for (const [vals, col] of bands) {
      ctx.fillStyle = col;
      ctx.beginPath();
      for (let i = 0; i < N; i++) {
        const v0 = acc[i] / totals[i];
        const py = y + h - v0 * (h - 13) * tr.energy[i];
        if (i === 0) ctx.moveTo(xOf(i), py);
        else ctx.lineTo(xOf(i), py);
      }
      for (let i = N - 1; i >= 0; i--) {
        acc[i] += vals[i];
        const v1 = acc[i] / totals[i];
        const py = y + h - v1 * (h - 13) * tr.energy[i];
        ctx.lineTo(xOf(i), py);
      }
      ctx.closePath();
      ctx.fill();
    }
  }

  // Track 2: Percussive (coral bars) vs Harmonic (emerald line)
  {
    const { y, h } = rows[1];
    const bw = Math.max(1.2, W / N);
    ctx.fillStyle = 'rgba(255, 95, 126, 0.62)';
    for (let i = 0; i < N; i++) {
      const ph = tr.percussive[i] * (h - 13);
      ctx.fillRect(xOf(i) - bw / 2, y + h - ph, bw, ph);
    }
    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      const py = y + h - tr.harmonic[i] * (h - 13);
      if (i === 0) ctx.moveTo(xOf(i), py);
      else ctx.lineTo(xOf(i), py);
    }
    ctx.stroke();
  }

  // Track 3: Stereo Pan & Width (or Brightness curve for mono)
  {
    const { y, h } = rows[2];
    const plotTop = y + 12;
    const plotH = Math.max(8, h - 13);
    const midY = plotTop + plotH * 0.5;
    if (profile.hasStereo) {
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(W, midY);
      ctx.stroke();
      ctx.setLineDash([]);
      // Width halo around center
      ctx.fillStyle = 'rgba(99, 102, 241, 0.24)';
      ctx.beginPath();
      for (let i = 0; i < N; i++) {
        const dy = tr.width[i] * (plotH * 0.44);
        if (i === 0) ctx.moveTo(xOf(i), midY - dy);
        else ctx.lineTo(xOf(i), midY - dy);
      }
      for (let i = N - 1; i >= 0; i--) {
        const dy = tr.width[i] * (plotH * 0.44);
        ctx.lineTo(xOf(i), midY + dy);
      }
      ctx.closePath();
      ctx.fill();
      // Signed pan line (left = sky blue, right = amber)
      for (let i = 1; i < N; i++) {
        const p0 = tr.pan[i - 1], p1 = tr.pan[i];
        ctx.strokeStyle = (p0 + p1) < 0 ? '#38bdf8' : '#fbbf24';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(xOf(i - 1), midY + p0 * (plotH * 0.46));
        ctx.lineTo(xOf(i), midY + p1 * (plotH * 0.46));
        ctx.stroke();
      }
    } else {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < N; i++) {
        const py = y + h - tr.brightness[i] * plotH;
        if (i === 0) ctx.moveTo(xOf(i), py);
        else ctx.lineTo(xOf(i), py);
      }
      ctx.stroke();
    }
  }

  // Track 4: Section mood ribbon + Novelty spikes
  {
    const { y, h } = rows[3];
    const total = Math.max(1, profile.durationMs);
    for (const sec of profile.sections) {
      const x0 = (sec.t0 / total) * W;
      const x1 = (sec.t1 / total) * W;
      ctx.fillStyle = MOOD_COLORS[sec.mood];
      ctx.globalAlpha = 0.24;
      ctx.fillRect(x0, y + 9, Math.max(2, x1 - x0 - 1), h - 9);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x0, y + h - 3, Math.max(2, x1 - x0 - 1), 3);
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      const py = y + h - 3 - tr.novelty[i] * (h - 12);
      if (i === 0) ctx.moveTo(xOf(i), py);
      else ctx.lineTo(xOf(i), py);
    }
    ctx.stroke();
    // Overlay per-section difficulty ceiling step curve when song ceiling profile is available
    if (ceiling?.sections.length) {
      const peakSr = Math.max(1, ceiling.recommendedMaxSr * 1.08);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 2]);
      ctx.beginPath();
      ceiling.sections.forEach((sc, idx) => {
        const x0 = (sc.t0 / total) * W;
        const x1 = (sc.t1 / total) * W;
        const frac = Math.max(0.08, Math.min(1, sc.maxSr / peakSr));
        const py = y + h - 4 - frac * Math.max(6, h - 15);
        if (idx === 0) ctx.moveTo(x0, py);
        else ctx.lineTo(x0, py);
        ctx.lineTo(x1, py);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // Crisp subtle row labels
  ctx.font = '600 8.5px Inter, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  ctx.textAlign = 'left';
  for (const r of rows) ctx.fillText(r.label, 5, r.y + 8.5);

  // Playhead cursor
  if (profile.durationMs > 0) {
    const px = Math.max(0, Math.min(W, (playheadMs / profile.durationMs) * W));
    ctx.fillStyle = SIGNAL;
    ctx.fillRect(Math.round(px), 0, 1.5, H);
  }
}

export function bindAudioDashboardSeek(
  canvas: HTMLCanvasElement,
  getDurationMs: () => number,
  onSeek: (ms: number) => void,
): void {
  if (canvas.dataset.audioSeekBound) return;
  canvas.dataset.audioSeekBound = '1';
  canvas.addEventListener('click', (e) => {
    const dur = getDurationMs();
    if (!(dur > 0)) return;
    const r = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    onSeek(frac * dur);
  });
}
