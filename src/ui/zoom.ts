/**
 * The editor's vertical zoom (how many pixels one millisecond takes in the lanes): limits, the
 * default, a logarithmic slider mapping, readable labels and per-browser persistence.
 * Pure helpers; the Editor and the toolbar use them.
 */

export const ZOOM_MIN = 0.05;
export const ZOOM_MAX = 3;
/**
 * The default spacing. It was 0.45 px/ms, which put 1/4 notes at 180 BPM only 37 px apart (about
 * twice a note's height), so streams looked packed. 0.6 gives 50 px there and still keeps about a
 * second of the song on a 700 px field.
 */
export const ZOOM_DEFAULT = 0.6;
export const ZOOM_STORAGE_KEY = 'maniamap.editor.zoom';
/** the slider's integer range: 0 … ZOOM_SLIDER_STEPS */
export const ZOOM_SLIDER_STEPS = 1000;

/** a usable zoom: inside the limits, the default for anything that is not a finite positive number */
export function clampZoom(pxPerMs: number): number {
  if (!Number.isFinite(pxPerMs) || pxPerMs <= 0) return ZOOM_DEFAULT;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, pxPerMs));
}

const LOG_SPAN = Math.log(ZOOM_MAX / ZOOM_MIN);

/** zoom to a slider position (logarithmic: each step is the same ratio) */
export function zoomToSlider(pxPerMs: number): number {
  return Math.round((Math.log(clampZoom(pxPerMs) / ZOOM_MIN) / LOG_SPAN) * ZOOM_SLIDER_STEPS);
}

/** slider position to zoom */
export function sliderToZoom(v: number): number {
  const f = Math.max(0, Math.min(1, (Number.isFinite(v) ? v : 0) / ZOOM_SLIDER_STEPS));
  return clampZoom(ZOOM_MIN * Math.exp(f * LOG_SPAN));
}

/** zoom relative to the default, in percent */
export function zoomPercent(pxPerMs: number): number {
  return Math.round((clampZoom(pxPerMs) / ZOOM_DEFAULT) * 100);
}

/** pixels between two snap ticks (one 1/divisor of a beat) */
export function snapGapPx(pxPerMs: number, beatLength: number, divisor: number): number {
  if (!(beatLength > 0) || !(divisor > 0)) return 0;
  return clampZoom(pxPerMs) * (beatLength / divisor);
}

/** the zoom that shows `beats` beats between the top of the field and the judgement line */
export function zoomForBeats(visiblePx: number, beatLength: number, beats: number): number {
  if (!(visiblePx > 0) || !(beatLength > 0) || !(beats > 0)) return ZOOM_DEFAULT;
  return clampZoom(visiblePx / (beatLength * beats));
}

/** "130% · 1/4 = 62 px · 4.2 s on screen" (parts left out when unknown) */
export function zoomLabel(pxPerMs: number, o: { beatLength?: number; divisor?: number; visiblePx?: number } = {}): string {
  const px = clampZoom(pxPerMs);
  const parts = [`${zoomPercent(px)}%`];
  if (o.beatLength && o.divisor) parts.push(`1/${o.divisor} = ${Math.round(snapGapPx(px, o.beatLength, o.divisor))} px`);
  if (o.visiblePx && o.visiblePx > 0) parts.push(`${(o.visiblePx / px / 1000).toFixed(1)} s on screen`);
  return parts.join(' · ');
}

type ReadStore = Pick<Storage, 'getItem'>;
type WriteStore = Pick<Storage, 'setItem'>;

/** the saved zoom, or the default (storage may be missing or throw) */
export function loadZoom(store: ReadStore | null | undefined): number {
  try {
    const raw = store?.getItem(ZOOM_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === '') return ZOOM_DEFAULT;
    return clampZoom(Number(raw));
  } catch { return ZOOM_DEFAULT; }
}

export function saveZoom(store: WriteStore | null | undefined, pxPerMs: number): void {
  try { store?.setItem(ZOOM_STORAGE_KEY, String(+clampZoom(pxPerMs).toFixed(4))); } catch { /* full or unavailable */ }
}
