/**
 * Pure SVG markup for the UI's charts and previews (no DOM, no canvas): pattern previews for
 * 1K–18K, the difficulty curve, skill radars, bars with targets, the section timeline, the hand
 * split and "target vs result" rows. Every colour comes from CSS classes bound to the theme's
 * custom properties, so the pictures follow light / dark mode and stay sharp at any zoom or DPI.
 * Interactive parts carry data attributes (data-t, data-boundary, data-sec) for the caller's
 * event handlers.
 */
import type { Note } from '../core/beatmap';
import type { RefNote } from '../analysis/patternlib';
import { starColor } from './stars';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r1 = (x: number) => Math.round(x * 10) / 10;
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

// ------------------------------------------------------------------ hands

/**
 * Which hand plays a column: 0 left, 1 right; 4-hand co-op from 11K (player 1: 0/1, player 2:
 * 2/3). The middle column of an odd key count up to 9K is shared (-1, the thumb / either hand).
 */
export function handOf(col: number, keys: number): number {
  const K = clamp(Math.round(keys), 1, 18);
  if (K <= 1) return 0;
  if (K <= 10) {
    if (K % 2 === 1 && K < 10 && col === (K - 1) / 2) return -1;
    return col < K / 2 ? 0 : 1;
  }
  const half = Math.floor(K / 2);
  if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
  return col - half < Math.floor((K - half) / 2) ? 2 : 3;
}

export const isCoop = (keys: number) => keys > 10;

// ------------------------------------------------------------------ pattern preview

export interface PatternPreviewOpts {
  width?: number;
  height?: number;
  /** ms shown, from tMin (default the notes' own span) */
  tMin?: number;
  tSpan?: number;
  /** beat length for the beat lines (ms) */
  beatMs?: number;
  title?: string;
}

/** a miniature playfield of `notes` in `keys` keys: lanes, hands, co-op divider, LNs, chords, lane numbers */
export function patternPreviewSvg(notes: readonly Note[], keys: number, o: PatternPreviewOpts = {}): string {
  const K = clamp(Math.round(keys), 1, 18);
  const W = o.width ?? 168, H = o.height ?? 124;
  const padX = 6, laneTop = 4, numH = K > 12 ? 9 : 11, judgeY = H - numH - 6;
  const playW = W - padX * 2, colW = playW / K;
  const tMin = o.tMin ?? (notes.length ? Math.min(...notes.map((n) => n.time)) - 150 : 0);
  const tSpan = o.tSpan ?? Math.max(1000, (notes.length ? Math.max(...notes.map((n) => n.endTime ?? n.time)) : 0) - tMin + 150);
  const yOf = (t: number) => judgeY - ((t - tMin) / tSpan) * (judgeY - laneTop);
  const parts: string[] = [];
  parts.push(`<svg class="viz viz-pattern" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(o.title ?? `${K}K pattern example`)}">`);
  parts.push(`<title>${esc(o.title ?? `${K}K pattern example`)}</title>`);
  parts.push(`<rect class="pv-bg" x="0" y="0" width="${W}" height="${H}" rx="8"/>`);
  // lanes, shaded by hand
  for (let c = 0; c < K; c++) {
    const h = handOf(c, K);
    parts.push(`<rect class="pv-lane pv-h${h < 0 ? 'm' : h}" x="${r1(padX + c * colW)}" y="${laneTop}" width="${r1(colW)}" height="${r1(judgeY - laneTop)}"/>`);
  }
  // beat lines
  const beat = o.beatMs ?? 400;
  for (let t = Math.ceil(tMin / beat) * beat; t <= tMin + tSpan; t += beat) {
    const y = yOf(t);
    if (y < laneTop || y > judgeY) continue;
    parts.push(`<line class="pv-beat" x1="${padX}" x2="${W - padX}" y1="${r1(y)}" y2="${r1(y)}"/>`);
  }
  // dividers: hands (2) or players (co-op)
  for (let c = 1; c < K; c++) {
    const x = r1(padX + c * colW);
    const coopMid = isCoop(K) && c === Math.floor(K / 2);
    const handEdge = !coopMid && handOf(c, K) !== handOf(c - 1, K) && handOf(c, K) >= 0 && handOf(c - 1, K) >= 0;
    parts.push(`<line class="${coopMid ? 'pv-coop' : handEdge ? 'pv-hand' : 'pv-div'}" x1="${x}" x2="${x}" y1="${laneTop}" y2="${judgeY}"/>`);
  }
  if (isCoop(K)) {
    const half = Math.floor(K / 2);
    parts.push(`<text class="pv-player" x="${r1(padX + (half * colW) / 2)}" y="${laneTop + 9}">P1</text>`);
    parts.push(`<text class="pv-player" x="${r1(padX + half * colW + ((K - half) * colW) / 2)}" y="${laneTop + 9}">P2</text>`);
  }
  if (!notes.length) {
    parts.push(`<text class="pv-empty" x="${W / 2}" y="${r1((laneTop + judgeY) / 2)}">Break · rest (0 notes)</text>`);
  }
  // chords: a thin connector across each row with 2+ notes
  const rows = new Map<number, number[]>();
  for (const n of notes) (rows.get(n.time) ?? rows.set(n.time, []).get(n.time)!).push(n.column);
  for (const [t, cols] of rows) {
    if (cols.length < 2) continue;
    const y = r1(yOf(t));
    const x0 = r1(padX + (Math.min(...cols) + 0.5) * colW), x1 = r1(padX + (Math.max(...cols) + 0.5) * colW);
    parts.push(`<line class="pv-chord" x1="${x0}" x2="${x1}" y1="${y}" y2="${y}"/>`);
  }
  const inset = Math.min(2, colW * 0.12);
  // LN bodies under the heads
  for (const n of notes) {
    if (n.endTime === undefined) continue;
    const y0 = yOf(n.time), y1 = yOf(n.endTime);
    parts.push(`<rect class="pv-ln" x="${r1(padX + n.column * colW + inset * 1.8)}" y="${r1(Math.min(y0, y1))}" width="${r1(Math.max(1.5, colW - inset * 3.6))}" height="${r1(Math.max(2, Math.abs(y0 - y1)))}" rx="1"/>`);
  }
  const headH = clamp(colW * 0.34, 2.6, 5.5);
  for (const n of notes) {
    const h = handOf(n.column, K);
    const y = yOf(n.time);
    parts.push(`<rect class="pv-head pv-n${h < 0 ? 'm' : h}" x="${r1(padX + n.column * colW + inset)}" y="${r1(y - headH / 2)}" width="${r1(Math.max(2, colW - inset * 2))}" height="${r1(headH)}" rx="${r1(Math.min(1.6, headH / 2))}"><title>lane ${n.column + 1}${n.endTime !== undefined ? ' · long note' : ''}${(rows.get(n.time)?.length ?? 1) > 1 ? ` · ${rows.get(n.time)!.length}-note chord` : ''}</title></rect>`);
  }
  parts.push(`<rect class="pv-judge" x="${padX}" y="${r1(judgeY)}" width="${r1(playW)}" height="1.6" rx=".8"/>`);
  // lane numbers (every lane up to 12K, every other lane beyond, plus the last)
  const every = K > 12 ? 2 : 1;
  for (let c = 0; c < K; c++) {
    if (c % every && c !== K - 1) continue;
    parts.push(`<text class="pv-num" x="${r1(padX + (c + 0.5) * colW)}" y="${H - 4}">${c + 1}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ difficulty curve

export interface CurveOpts {
  width?: number;
  height?: number;
  durationMs: number;
  /** the chart's star rating (for colouring) */
  stars: number;
  /** target band drawn as a horizontal stripe, in curve units relative to the peak */
  target?: { stars: number; tolerance: number };
  /** section boundaries / breaks under the curve */
  sections?: { t0: number; t1: number; isBreak?: boolean; label?: string }[];
}

/** difficulty over time: filled area + line, gradient by local difficulty, optional target band and sections */
export function difficultyCurveSvg(curve: readonly number[], o: CurveOpts): string {
  const W = o.width ?? 640, H = o.height ?? 120;
  const v = curve.length ? curve : [0];
  const max = Math.max(...v, 1e-6);
  const x = (i: number) => (i / Math.max(1, v.length - 1)) * W;
  const y = (val: number) => H - 4 - (val / max) * (H - 12);
  const line = v.map((val, i) => `${i ? 'L' : 'M'}${r1(x(i))} ${r1(y(val))}`).join('');
  const area = `M0 ${H}${v.map((val, i) => `L${r1(x(i))} ${r1(y(val))}`).join('')}L${W} ${H}Z`;
  const stops: string[] = [];
  for (let i = 0; i <= 10; i++) {
    const idx = Math.min(v.length - 1, Math.floor((i / 10) * v.length));
    const level = clamp((v[idx] / max) * o.stars * 1.05, 0, 13);
    stops.push(`<stop offset="${i / 10}" stop-color="${starColor(level)}"/>`);
  }
  const parts: string[] = [];
  parts.push(`<svg class="viz viz-curve" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Difficulty over time">`);
  parts.push(`<defs><linearGradient id="curve-grad" x1="0" x2="1" y1="0" y2="0">${stops.join('')}</linearGradient></defs>`);
  for (const s of o.sections ?? []) {
    const x0 = r1((s.t0 / Math.max(1, o.durationMs)) * W), x1 = r1((s.t1 / Math.max(1, o.durationMs)) * W);
    if (s.isBreak) parts.push(`<rect class="cv-break" x="${x0}" y="0" width="${r1(Math.max(0.5, x1 - x0))}" height="${H}"><title>${esc(s.label ?? 'Break')}</title></rect>`);
    parts.push(`<line class="cv-sec" x1="${x0}" x2="${x0}" y1="0" y2="${H}"/>`);
  }
  if (o.target && o.stars > 0) {
    // the curve is relative: its peak is about the chart's stars; draw the band at the same scale
    const toY = (s: number) => y((s / (o.stars * 1.05)) * max);
    const yt = clamp(toY(o.target.stars + o.target.tolerance), 0, H), yb = clamp(toY(o.target.stars - o.target.tolerance), 0, H);
    parts.push(`<rect class="cv-target" x="0" y="${r1(Math.min(yt, yb))}" width="${W}" height="${r1(Math.max(1, Math.abs(yb - yt)))}"><title>target ★${o.target.stars.toFixed(2)} ± ${o.target.tolerance}</title></rect>`);
  }
  parts.push(`<path class="cv-area" d="${area}" fill="url(#curve-grad)"/>`);
  parts.push(`<path class="cv-line" d="${line}" stroke="url(#curve-grad)" vector-effect="non-scaling-stroke"/>`);
  parts.push(`<g class="cv-hover" visibility="hidden"><line class="cv-cursor" x1="0" x2="0" y1="0" y2="${H}" vector-effect="non-scaling-stroke"/></g>`);
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ radar

export interface RadarAxis { label: string; value: number; target?: number; title?: string }

/** a radar of up to ~8 axes on 0..max: the chart's polygon, an optional target polygon, labelled spokes */
export function radarSvg(axes: readonly RadarAxis[], o: { max: number; size?: number; label?: string } = { max: 100 }): string {
  const S = o.size ?? 220, cx = S / 2, cy = S / 2, R = S / 2 - 34;
  const n = Math.max(3, axes.length);
  const pt = (i: number, val: number) => {
    const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
    const rr = (clamp(val, 0, o.max) / o.max) * R;
    return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr];
  };
  const poly = (vals: number[]) => vals.map((val, i) => pt(i, val).map(r1).join(',')).join(' ');
  const parts: string[] = [];
  parts.push(`<svg class="viz viz-radar" viewBox="0 0 ${S} ${S}" role="img" aria-label="${esc(o.label ?? 'Radar')}">`);
  for (const f of [0.25, 0.5, 0.75, 1]) parts.push(`<polygon class="rd-ring" points="${poly(axes.map(() => o.max * f))}"/>`);
  axes.forEach((ax, i) => {
    const [x, y] = pt(i, o.max);
    parts.push(`<line class="rd-spoke" x1="${cx}" y1="${cy}" x2="${r1(x)}" y2="${r1(y)}"/>`);
    const [lx, ly] = pt(i, o.max * 1.2);
    const anchor = Math.abs(lx - cx) < 6 ? 'middle' : lx < cx ? 'end' : 'start';
    parts.push(`<text class="rd-label" x="${r1(lx)}" y="${r1(ly + 3)}" text-anchor="${anchor}">${esc(ax.label)}</text>`);
  });
  if (axes.some((a) => a.target !== undefined)) parts.push(`<polygon class="rd-target" points="${poly(axes.map((a) => a.target ?? 0))}"/>`);
  parts.push(`<polygon class="rd-value" points="${poly(axes.map((a) => a.value))}"/>`);
  axes.forEach((ax, i) => {
    const [x, y] = pt(i, ax.value);
    parts.push(`<circle class="rd-dot" cx="${r1(x)}" cy="${r1(y)}" r="2.6"><title>${esc(ax.title ?? `${ax.label} ${ax.value.toFixed(1)}${ax.target !== undefined ? ` (target ${ax.target.toFixed(1)})` : ''}`)}</title></circle>`);
  });
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ bars

export interface BarRow { label: string; value: number; max?: number; color?: string; target?: number; display?: string; title?: string; tone?: 'ok' | 'warn' | 'bad' }

/** horizontal bars with optional target ticks; rows of equal height, label left, value right */
export function barsSvg(rows: readonly BarRow[], o: { width?: number; rowH?: number; labelW?: number; valueW?: number; label?: string } = {}): string {
  const W = o.width ?? 320, rh = o.rowH ?? 18, lw = o.labelW ?? 108, vw = o.valueW ?? 46;
  const H = Math.max(rh, rows.length * rh);
  const bw = W - lw - vw - 8;
  const parts: string[] = [];
  parts.push(`<svg class="viz viz-bars" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.label ?? 'Bars')}">`);
  rows.forEach((r, i) => {
    const y = i * rh, max = r.max ?? 1;
    const w = r1(clamp(r.value / max, 0, 1) * bw);
    parts.push(`<g class="br-row${r.tone ? ` br-${r.tone}` : ''}">`);
    if (r.title) parts.push(`<title>${esc(r.title)}</title>`);
    parts.push(`<text class="br-label" x="0" y="${y + rh * 0.68}">${esc(r.label)}</text>`);
    parts.push(`<rect class="br-track" x="${lw}" y="${y + rh * 0.28}" width="${bw}" height="${r1(rh * 0.44)}" rx="${r1(rh * 0.22)}"/>`);
    parts.push(`<rect class="br-fill" x="${lw}" y="${y + rh * 0.28}" width="${w}" height="${r1(rh * 0.44)}" rx="${r1(rh * 0.22)}"${r.color ? ` style="fill:${esc(r.color)}"` : ''}/>`);
    if (r.target !== undefined) {
      const tx = r1(lw + clamp(r.target / max, 0, 1) * bw);
      parts.push(`<line class="br-target" x1="${tx}" x2="${tx}" y1="${y + rh * 0.12}" y2="${y + rh * 0.88}"/>`);
    }
    parts.push(`<text class="br-value" x="${W}" y="${y + rh * 0.68}" text-anchor="end">${esc(r.display ?? String(Math.round(r.value)))}</text>`);
    parts.push('</g>');
  });
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ target vs result

export interface TargetRow {
  label: string;
  actual: number;
  /** the asked-for value and an allowed band around it (either or both) */
  target?: number;
  lo?: number;
  hi?: number;
  /** axis range */
  min: number;
  max: number;
  unit?: string;
  digits?: number;
}

export const withinTarget = (r: TargetRow): boolean => (r.lo === undefined || r.actual >= r.lo - 1e-9) && (r.hi === undefined || r.actual <= r.hi + 1e-9);

/** bullet rows: axis, allowed band, target tick, actual marker (green inside the band, amber outside) */
export function targetVsActualSvg(rows: readonly TargetRow[], o: { width?: number; rowH?: number } = {}): string {
  const W = o.width ?? 320, rh = o.rowH ?? 26, lw = 86, vw = 92;
  const H = Math.max(rh, rows.length * rh);
  const aw = W - lw - vw - 10;
  const parts: string[] = [`<svg class="viz viz-tva" viewBox="0 0 ${W} ${H}" role="img" aria-label="Target vs result">`];
  rows.forEach((r, i) => {
    const y = i * rh, mid = y + rh / 2;
    const span = Math.max(1e-9, r.max - r.min);
    const X = (v: number) => r1(lw + clamp((v - r.min) / span, 0, 1) * aw);
    const ok = withinTarget(r);
    const d = r.digits ?? 2;
    parts.push(`<g class="tv-row ${ok ? 'tv-ok' : 'tv-off'}"><title>${esc(`${r.label}: ${r.actual.toFixed(d)}${r.unit ?? ''}${r.target !== undefined ? ` (target ${r.target.toFixed(d)}${r.unit ?? ''})` : ''}${r.lo !== undefined || r.hi !== undefined ? ` · allowed ${r.lo !== undefined ? r.lo.toFixed(d) : '–'}…${r.hi !== undefined ? r.hi.toFixed(d) : '–'}` : ''}`)}</title>`);
    parts.push(`<text class="tv-label" x="0" y="${mid + 4}">${esc(r.label)}</text>`);
    parts.push(`<line class="tv-axis" x1="${lw}" x2="${lw + aw}" y1="${mid}" y2="${mid}"/>`);
    if (r.lo !== undefined || r.hi !== undefined) {
      const a = X(r.lo ?? r.min), b = X(r.hi ?? r.max);
      parts.push(`<rect class="tv-band" x="${a}" y="${mid - 5}" width="${r1(Math.max(1.5, b - a))}" height="10" rx="3"/>`);
    }
    if (r.target !== undefined) parts.push(`<line class="tv-target" x1="${X(r.target)}" x2="${X(r.target)}" y1="${mid - 8}" y2="${mid + 8}"/>`);
    parts.push(`<circle class="tv-actual" cx="${X(r.actual)}" cy="${mid}" r="4.5"/>`);
    parts.push(`<text class="tv-value" x="${W}" y="${mid + 4}" text-anchor="end">${esc(`${r.actual.toFixed(d)}${r.target !== undefined ? ` / ${r.target.toFixed(d)}` : ''}${r.unit ?? ''}`)}</text>`);
    parts.push('</g>');
  });
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ section timeline

export interface TimelineSection {
  id: string;
  t0: number;
  t1: number;
  mood: string;
  isBreak: boolean;
  label: string;
  stars?: number;
  /** 'warn' / 'info' when the resolver reported something for this section */
  issue?: 'warn' | 'info';
}

/**
 * The song as a bar of sections: mood colours, breaks hatched, the selected one outlined, draggable
 * boundary handles between neighbours (data-boundary = index of the section on the left), issue
 * badges, a playhead. Each section carries data-sec for click-to-select.
 */
export function sectionTimelineSvg(sections: readonly TimelineSection[], durationMs: number, o: { width?: number; height?: number; selectedId?: string | null; playheadMs?: number } = {}): string {
  const W = o.width ?? 600, H = o.height ?? 38;
  const dur = Math.max(1, durationMs);
  const X = (t: number) => r1((clamp(t, 0, dur) / dur) * W);
  const top = 4, bh = H - 14;
  const parts: string[] = [];
  parts.push(`<svg class="viz viz-timeline" viewBox="0 0 ${W} ${H}" role="group" aria-label="Sections over the song">`);
  parts.push(`<defs><pattern id="tl-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect class="tl-hatch-bg" width="6" height="6"/><line class="tl-hatch" x1="0" y1="0" x2="0" y2="6"/></pattern></defs>`);
  parts.push(`<rect class="tl-track" x="0" y="${top}" width="${W}" height="${bh}" rx="5"/>`);
  for (const s of sections) {
    const x0 = X(s.t0), x1 = X(s.t1);
    const sel = s.id === o.selectedId;
    parts.push(`<g class="tl-sec tl-${esc(s.mood.toLowerCase())}${s.isBreak ? ' tl-break' : ''}${sel ? ' tl-sel' : ''}" data-sec="${esc(s.id)}" tabindex="0" role="button" aria-label="${esc(`${s.label}${s.isBreak ? ' (break)' : s.stars !== undefined ? ` ★${s.stars.toFixed(1)}` : ''}`)}">`);
    parts.push(`<title>${esc(`${s.label}${s.isBreak ? ' · break' : s.stars !== undefined ? ` · ★${s.stars.toFixed(2)}` : ''}`)}</title>`);
    parts.push(`<rect class="tl-body" x="${x0}" y="${top}" width="${r1(Math.max(1, x1 - x0))}" height="${bh}" rx="4"${s.isBreak ? ' fill="url(#tl-hatch)"' : ''}/>`);
    if (s.issue) parts.push(`<circle class="tl-issue tl-issue-${s.issue}" cx="${r1(Math.min(x1 - 6, x0 + 7))}" cy="${top + 6}" r="3.6"/>`);
    parts.push('</g>');
  }
  // boundary handles between touching sections
  for (let i = 0; i + 1 < sections.length; i++) {
    const a = sections[i], b = sections[i + 1];
    if (Math.abs(a.t1 - b.t0) > 2) continue;
    const x = X(a.t1);
    parts.push(`<g class="tl-handle" data-boundary="${i}" role="slider" aria-label="Boundary between ${esc(a.label)} and ${esc(b.label)}" aria-valuemin="0" aria-valuemax="${Math.round(dur)}" aria-valuenow="${Math.round(a.t1)}" tabindex="0"><rect class="tl-grip" x="${r1(x - 4)}" y="${top - 2}" width="8" height="${bh + 4}" rx="3"/><line class="tl-grip-line" x1="${x}" x2="${x}" y1="${top + 3}" y2="${top + bh - 3}"/></g>`);
  }
  if (o.playheadMs !== undefined && o.playheadMs >= 0) {
    const x = X(o.playheadMs);
    parts.push(`<line class="tl-playhead" x1="${x}" x2="${x}" y1="0" y2="${H - 8}" vector-effect="non-scaling-stroke"/>`);
  }
  // minute ticks
  for (let t = 0; t <= dur; t += 30000) parts.push(`<text class="tl-tick" x="${X(t)}" y="${H - 1}" text-anchor="${t === 0 ? 'start' : 'middle'}">${Math.floor(t / 60000)}:${String(Math.floor((t % 60000) / 1000)).padStart(2, '0')}</text>`);
  parts.push('</svg>');
  return parts.join('');
}

/** the time under an x position in a timeline of `width` (for drags and clicks) */
export const timeAtX = (x: number, width: number, durationMs: number) => clamp((x / Math.max(1, width)) * durationMs, 0, durationMs);

// ------------------------------------------------------------------ hand split

/** a strip of K lanes coloured by hand, with the co-op / hand divider: what the key layout asks of the hands */
export function handSplitSvg(keys: number, o: { width?: number; height?: number } = {}): string {
  const K = clamp(Math.round(keys), 1, 18);
  const W = o.width ?? 132, H = o.height ?? 22;
  const gap = K > 12 ? 1 : 1.5;
  const cw = (W - gap * (K - 1)) / K;
  const parts: string[] = [`<svg class="viz viz-hands" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${K}K: ${isCoop(K) ? 'two players, four hands' : K === 1 ? 'one hand' : 'two hands'}`)}">`];
  for (let c = 0; c < K; c++) {
    const h = handOf(c, K);
    parts.push(`<rect class="hs-lane hs-h${h < 0 ? 'm' : h}" x="${r1(c * (cw + gap))}" y="2" width="${r1(cw)}" height="${H - 8}" rx="${r1(Math.min(3, cw / 3))}"><title>lane ${c + 1}: ${h < 0 ? 'either hand' : isCoop(K) ? `player ${h < 2 ? 1 : 2}, ${h % 2 ? 'right' : 'left'} hand` : h ? 'right hand' : 'left hand'}</title></rect>`);
  }
  if (isCoop(K)) {
    const x = r1(Math.floor(K / 2) * (cw + gap) - gap / 2);
    parts.push(`<line class="hs-coop" x1="${x}" x2="${x}" y1="0" y2="${H}"/>`);
  }
  parts.push('</svg>');
  return parts.join('');
}

// ------------------------------------------------------------------ decoration

/** the empty state: a quiet playfield with a few notes falling (decorative) */
export function emptyStateSvg(): string {
  const lanes = 7, W = 160, H = 96, cw = 18, x0 = (W - lanes * cw) / 2;
  const notes: [number, number, number?][] = [[1, 18], [4, 30], [2, 46, 70], [6, 52], [0, 64], [5, 78], [3, 86]];
  const parts = [`<svg class="viz viz-empty" viewBox="0 0 ${W} ${H}" aria-hidden="true">`];
  for (let c = 0; c < lanes; c++) parts.push(`<rect class="es-lane" x="${x0 + c * cw}" y="6" width="${cw - 2}" height="${H - 16}" rx="4"/>`);
  for (const [c, y, end] of notes) {
    if (end !== undefined) parts.push(`<rect class="es-ln" x="${x0 + c * cw + 4}" y="${y}" width="${cw - 10}" height="${end - y}" rx="2"/>`);
    parts.push(`<rect class="es-note es-n${c % 3}" x="${x0 + c * cw + 1}" y="${end ?? y}" width="${cw - 4}" height="5" rx="2.5"/>`);
  }
  parts.push(`<rect class="es-judge" x="${x0}" y="${H - 12}" width="${lanes * cw - 2}" height="2" rx="1"/></svg>`);
  return parts.join('');
}

// ------------------------------------------------------------------ reference arrangement diagram

export interface ReferencePatternSvgOpts {
  width?: number;
  height?: number;
  beats?: number;
  /** Draw kinematic flow arrows connecting consecutive rows. */
  showFlow?: boolean;
  /** Draw beat numbers along the left gutter. */
  showBeatLabels?: boolean;
  /** Optional active audition cursor in beats (0..beats). */
  playheadBeat?: number | null;
  /** Highlight this diagram as an anti-pattern ("bad") reference. */
  badTone?: boolean;
  title?: string;
}

/** Snap colour class matching osu! editor convention (1/1 white, 1/2 red, 1/4 blue/teal, 1/3 purple). */
function beatSnapClass(beat: number): string {
  const frac = Math.abs(beat - Math.round(beat));
  if (frac < 0.04) return 'rv-s1';
  if (Math.abs(frac - 0.5) < 0.04) return 'rv-s2';
  if (Math.abs(frac - 0.25) < 0.04 || Math.abs(frac - 0.75) < 0.04) return 'rv-s4';
  if (Math.abs(frac - 1 / 3) < 0.05 || Math.abs(frac - 2 / 3) < 0.05) return 'rv-s3';
  return 'rv-s8';
}

/**
 * Rich interactive SVG playfield for the Pattern Reference Library (1K–18K):
 * snap-coloured beat grid lines, hand shading, 11K–18K co-op divider, optional kinematic flow
 * polylines, modding flaw highlights, and a live audition playhead line.
 */
export function referencePatternSvg(
  notes: readonly RefNote[],
  keys: number,
  o: ReferencePatternSvgOpts = {},
): string {
  const K = clamp(Math.round(keys), 1, 18);
  const beats = Math.max(1, o.beats ?? 4);
  const W = o.width ?? 260;
  const H = o.height ?? 240;
  const gutterL = o.showBeatLabels ? 24 : 8;
  const padR = 8;
  const laneTop = 10;
  const numH = K > 12 ? 12 : 14;
  const judgeY = H - numH - 8;
  const playW = W - gutterL - padR;
  const colW = playW / K;
  const spanBeats = beats + 0.35;
  const yOf = (b: number) => judgeY - ((b + 0.12) / spanBeats) * (judgeY - laneTop);

  const parts: string[] = [];
  parts.push(
    `<svg class="viz viz-ref${o.badTone ? ' viz-ref-bad' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(o.title ?? `${K}K reference arrangement`)}">`,
  );
  parts.push(`<title>${esc(o.title ?? `${K}K reference arrangement`)}</title>`);
  parts.push(`<rect class="pv-bg${o.badTone ? ' rv-bg-bad' : ''}" x="0" y="0" width="${W}" height="${H}" rx="4"/>`);

  // Hand-shaded lanes
  for (let c = 0; c < K; c++) {
    const h = handOf(c, K);
    parts.push(`<rect class="pv-lane pv-h${h < 0 ? 'm' : h}" x="${r1(gutterL + c * colW)}" y="${laneTop}" width="${r1(colW)}" height="${r1(judgeY - laneTop)}"/>`);
  }

  // Beat & subdivision grid lines (1/4 subtle, 1/2 medium, 1/1 strong)
  for (let q = 0; q <= beats * 4; q++) {
    const b = q / 4;
    const y = yOf(b);
    if (y < laneTop - 0.5 || y > judgeY + 0.5) continue;
    const cls = q % 4 === 0 ? 'rv-grid-1' : q % 2 === 0 ? 'rv-grid-2' : 'rv-grid-4';
    parts.push(`<line class="${cls}" x1="${gutterL}" x2="${W - padR}" y1="${r1(y)}" y2="${r1(y)}"/>`);
    if (o.showBeatLabels && q % 4 === 0 && b < beats) {
      parts.push(`<text class="rv-beat-lbl" x="${gutterL - 4}" y="${r1(y + 3)}">${Math.round(b) + 1}</text>`);
    }
  }

  // Column & hand / co-op dividers
  for (let c = 1; c < K; c++) {
    const x = r1(gutterL + c * colW);
    const coopMid = isCoop(K) && c === Math.floor(K / 2);
    const handEdge = !coopMid && handOf(c, K) !== handOf(c - 1, K) && handOf(c, K) >= 0 && handOf(c - 1, K) >= 0;
    parts.push(`<line class="${coopMid ? 'pv-coop' : handEdge ? 'pv-hand' : 'pv-div'}" x1="${x}" x2="${x}" y1="${laneTop}" y2="${judgeY}"/>`);
  }
  if (isCoop(K)) {
    const half = Math.floor(K / 2);
    parts.push(`<text class="pv-player" x="${r1(gutterL + (half * colW) / 2)}" y="${laneTop + 10}">P1</text>`);
    parts.push(`<text class="pv-player" x="${r1(gutterL + half * colW + ((K - half) * colW) / 2)}" y="${laneTop + 10}">P2</text>`);
  }

  // Group into rows for chord bars and optional flow path
  const rowMap = new Map<number, RefNote[]>();
  for (const nt of notes) {
    const q = Math.round(nt.beat * 48) / 48;
    const list = rowMap.get(q) ?? [];
    list.push(nt);
    rowMap.set(q, list);
  }
  const sortedBeats = [...rowMap.keys()].sort((a, b) => a - b);

  // Optional kinematic flow polyline linking consecutive row centroids
  if (o.showFlow && sortedBeats.length >= 2) {
    const pts: Array<{ x: number; y: number; cols: number[]; beat: number }> = sortedBeats.map((b) => {
      const row = rowMap.get(b)!;
      const avgCol = row.reduce((s, r) => s + r.col, 0) / row.length;
      return { x: gutterL + (avgCol + 0.5) * colW, y: yOf(b), cols: row.map((r) => r.col), beat: b };
    });
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const sameLaneJack = b.beat - a.beat <= 0.3 && a.cols.some((c) => b.cols.includes(c));
      parts.push(`<line class="${sameLaneJack ? 'rv-flow-jack' : 'rv-flow'}" x1="${r1(a.x)}" y1="${r1(a.y)}" x2="${r1(b.x)}" y2="${r1(b.y)}"/>`);
    }
  }

  // Chord connectors
  for (const b of sortedBeats) {
    const row = rowMap.get(b)!;
    if (row.length < 2) continue;
    const y = r1(yOf(b));
    const cols = row.map((r) => r.col);
    const x0 = r1(gutterL + (Math.min(...cols) + 0.5) * colW);
    const x1 = r1(gutterL + (Math.max(...cols) + 0.5) * colW);
    parts.push(`<line class="pv-chord" x1="${x0}" x2="${x1}" y1="${y}" y2="${y}"/>`);
  }

  // LN bodies
  const inset = Math.min(2.6, colW * 0.14);
  for (const nt of notes) {
    if (!nt.lnBeats || nt.lnBeats <= 0) continue;
    const y0 = yOf(nt.beat);
    const y1 = yOf(Math.min(beats + 0.15, nt.beat + nt.lnBeats));
    parts.push(
      `<rect class="pv-ln${nt.flaw ? ' rv-flaw-ln' : ''}" x="${r1(gutterL + nt.col * colW + inset * 1.7)}" y="${r1(Math.min(y0, y1))}" width="${r1(Math.max(2, colW - inset * 3.4))}" height="${r1(Math.max(3, Math.abs(y0 - y1)))}" rx="1.5"/>`,
    );
  }

  // Note heads (snap-accented border / flaw highlight)
  const headH = clamp(colW * 0.32, 3.4, 7.5);
  for (const nt of notes) {
    const h = handOf(nt.col, K);
    const y = yOf(nt.beat);
    const snapCls = beatSnapClass(nt.beat);
    const cls = nt.flaw
      ? 'pv-head rv-flaw'
      : `pv-head pv-n${h < 0 ? 'm' : h} ${snapCls}${nt.accent ? ' rv-accent' : ''}`;
    const tip = `beat ${(nt.beat + 1).toFixed(2)} · lane ${nt.col + 1}${nt.lnBeats ? ` · LN ${nt.lnBeats}b` : ''}${nt.flaw ? ' · modding issue' : ''}`;
    parts.push(
      `<rect class="${cls}" x="${r1(gutterL + nt.col * colW + inset)}" y="${r1(y - headH / 2)}" width="${r1(Math.max(2.4, colW - inset * 2))}" height="${r1(headH)}" rx="${r1(Math.min(2, headH / 2))}"><title>${esc(tip)}</title></rect>`,
    );
  }

  // Audition playhead
  if (o.playheadBeat != null && o.playheadBeat >= 0 && o.playheadBeat <= beats + 0.1) {
    const py = r1(yOf(o.playheadBeat));
    parts.push(`<line class="rv-playhead" x1="${gutterL}" x2="${W - padR}" y1="${py}" y2="${py}"/>`);
  }

  // Judgement bar & lane numbers
  parts.push(`<rect class="pv-judge" x="${gutterL}" y="${r1(judgeY)}" width="${r1(playW)}" height="2" rx="1"/>`);
  const every = K > 12 ? 2 : 1;
  for (let c = 0; c < K; c++) {
    if (c % every && c !== K - 1) continue;
    parts.push(`<text class="pv-num" x="${r1(gutterL + (c + 0.5) * colW)}" y="${H - 4}">${c + 1}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
