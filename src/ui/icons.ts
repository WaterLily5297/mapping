/**
 * One way to put an icon in the UI: the SVG sprite in index.html (`<symbol id="i-…">`, 24×24,
 * 1.8 stroke, round caps, `currentColor`), referenced by name. Icons follow the text colour and the
 * theme; nothing in the UI uses Unicode glyphs or emoji as icons.
 */

export const ICONS = [
  'play', 'pause', 'upload', 'music', 'spark', 'edit', 'download', 'plus', 'minus', 'dice', 'x', 'layers', 'check', 'mark', 'alert',
  'refresh', 'undo', 'redo', 'star', 'arrow-up', 'arrow-down', 'arrow-right', 'prev', 'next', 'seek', 'merge', 'split',
  'info', 'sliders', 'shield', 'target', 'funnel', 'file', 'hands', 'chart', 'book',
] as const;
export type IconName = (typeof ICONS)[number];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** markup for one icon (decorative unless a title is given) */
export function icon(name: IconName, o: { cls?: string; title?: string } = {}): string {
  const cls = `ic ic-${name}${o.cls ? ` ${o.cls}` : ''}`;
  return o.title
    ? `<svg class="${cls}" role="img" aria-label="${esc(o.title)}"><title>${esc(o.title)}</title><use href="#i-${name}"/></svg>`
    : `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** the same icon as a DOM element */
export function iconEl(name: IconName, cls?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `ic ic-${name}${cls ? ` ${cls}` : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** an icon button's content: the icon, an optional visible label, and an accessible name */
export function setButtonIcon(btn: HTMLElement, name: IconName, o: { label?: string; aria?: string } = {}): void {
  btn.replaceChildren(iconEl(name));
  if (o.label) { const sp = document.createElement('span'); sp.textContent = o.label; btn.append(sp); }
  const aria = o.aria ?? o.label ?? btn.title;
  if (aria) btn.setAttribute('aria-label', aria);
  btn.dataset.icon = name;
}

/** a play / pause toggle: icon, `data-state` ("playing" / "paused") and accessible name */
export function setPlayState(btn: HTMLElement, playing: boolean): void {
  if (btn.dataset.state === (playing ? 'playing' : 'paused') && btn.firstElementChild) return;
  setButtonIcon(btn, playing ? 'pause' : 'play', { aria: playing ? 'Pause' : 'Play' });
  btn.dataset.state = playing ? 'playing' : 'paused';
}

/** the star rating badge: a star icon and the number */
export function starBadgeHtml(stars: number): string {
  return `${icon('star', { cls: 'star-ic' })}<span class="star-num">${stars.toFixed(2)}</span>`;
}

/**
 * Visible text that uses ★ as the unit of a star rating: the glyph becomes the sprite's star so it
 * matches the badges (the text stays the same for screen readers through the icon's label).
 */
export function starTextHtml(text: string): string {
  return esc(text).replace(/★/g, '<svg class="ic star-ic inline" role="img" aria-label="stars"><use href="#i-star"/></svg>');
}

/** set an element's text, drawing ★ as the star icon */
export function setStarText(el: HTMLElement, text: string): void {
  el.innerHTML = starTextHtml(text);
}
