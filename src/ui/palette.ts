/**
 * Accent colours for the canvases (playfield, song bar, audio dashboards). The canvases are dark
 * work surfaces in both themes, so they use fixed values that match the stylesheet's signal
 * yellow and teal instead of reading CSS variables on every frame.
 */

/** Signal yellow: judgement line, playhead, selection, the loudest parts. */
export const SIGNAL = '#ffd000';
/** Amber between signal yellow and orange: the middle step of heat scales. */
export const AMBER = '#ff9a1f';
/** Teal: ranges, secondary marks, the cool end of gradients. */
export const COOL = '#3cc9bd';
/** Orange: a section that builds up. */
export const BUILD = '#ff7a33';

/** `#rrggbb` (or `#rgb`) with an alpha, as a CSS `rgba()` string. Alpha is clamped to 0..1. */
export function rgba(hex: string, alpha: number): string {
  const h = hex.trim().replace(/^#/, '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) throw new Error(`not a hex colour: ${hex}`);
  const n = parseInt(full, 16);
  const a = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${+a.toFixed(3)})`;
}
