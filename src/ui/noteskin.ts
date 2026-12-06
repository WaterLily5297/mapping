/**
 * Note skin for the playfield preview and the editor: "Personal Jade - All Modes" by LN_Yonya,
 * bundled with the author's permission (see THIRD_PARTY_NOTICES.md). Only the four mania note
 * images are included. The per-column image layout and the note height come from the skin's
 * skin.ini ([Mania] NoteImage#, ColumnWidth, WidthForNoteHeightScale); key counts the skin does
 * not define (11K, 13K, 15K, 17K) use the same alternating layout as its neighbours.
 */

export type NoteImageName = 'note1' | 'note2' | 'noteS';

/** skin.ini column layouts: 1 = note1, 2 = note2, S = noteS, left to right */
const LAYOUT: Readonly<Record<number, string>> = {
  1: 'S', 2: '22', 3: '2S2', 4: '2112', 5: '21S12', 6: '212212', 7: '212S212', 8: '21211212',
  9: '2121S1212', 10: '2121221212', 12: '212212212212', 14: '212S212212S212',
  16: '2121121221211212', 18: '2121S12122121S1212',
};

/** skin.ini [ColumnWidth, WidthForNoteHeightScale] per key count */
const SIZE: Readonly<Record<number, readonly [number, number]>> = {
  1: [70, 129], 2: [70, 129], 3: [70, 129], 4: [70, 140], 5: [60, 120], 6: [55, 90], 7: [49, 90],
  8: [44, 81], 9: [42, 77], 10: [38, 70], 12: [33, 61], 14: [29, 53], 16: [26, 48], 18: [23, 42],
};

/** the note images are 256 x 82 px */
const NOTE_ASPECT = 82 / 256;

const CODE: Readonly<Record<string, NoteImageName>> = { '1': 'note1', '2': 'note2', S: 'noteS' };

/** alternating layout from the outer edge (note2, note1, ...), noteS in the middle of odd counts */
function alternating(keys: number): string {
  const half = Math.floor(keys / 2);
  let left = '';
  for (let i = 0; i < half; i++) left += i % 2 === 0 ? '2' : '1';
  return left + (keys % 2 ? 'S' : '') + [...left].reverse().join('');
}

/** which note image the skin uses for column `c` (0-based) of a `keys`-key chart */
export function noteImageFor(c: number, keys: number): NoteImageName {
  const k = Math.max(1, Math.min(18, Math.round(keys)));
  const layout = LAYOUT[k] ?? alternating(k);
  const code = layout[Math.max(0, Math.min(k - 1, c))];
  return CODE[code];
}

/** note height as a share of the column width (WidthForNoteHeightScale / ColumnWidth x image aspect) */
export function noteHeightRatio(keys: number): number {
  const k = Math.max(1, Math.min(18, Math.round(keys)));
  // key counts without their own section take the nearest smaller one the skin defines
  let s = SIZE[k];
  for (let j = k; !s && j >= 1; j--) s = SIZE[j];
  const [colW, heightW] = s ?? [70, 140];
  return (heightW / colW) * NOTE_ASPECT;
}

export interface NoteSkin {
  notes: Readonly<Record<NoteImageName, HTMLImageElement>>;
  /** long-note body, drawn from the tail down as osu! does by default (NoteBodyStyle 1) */
  body: HTMLImageElement;
}

const URLS: Readonly<Record<NoteImageName | 'noteL', string>> = {
  note1: new URL('./skin/personal-jade/note1.png', import.meta.url).href,
  note2: new URL('./skin/personal-jade/note2.png', import.meta.url).href,
  noteS: new URL('./skin/personal-jade/noteS.png', import.meta.url).href,
  noteL: new URL('./skin/personal-jade/noteL.png', import.meta.url).href,
};

let loaded: NoteSkin | null = null;
let loading: Promise<NoteSkin> | null = null;

async function image(url: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

/** Load and decode the skin images once. Until it resolves, callers draw the built-in notes. */
export function loadNoteSkin(): Promise<NoteSkin> {
  loading ??= Promise.all([image(URLS.note1), image(URLS.note2), image(URLS.noteS), image(URLS.noteL)])
    .then(([note1, note2, noteS, body]) => (loaded = { notes: { note1, note2, noteS }, body }));
  return loading;
}

/** the decoded skin, or null while it is still loading (or failed to load) */
export function noteSkin(): NoteSkin | null {
  return loaded;
}

/**
 * Draw a long-note body between y = top (the tail) and y = bottom, `w` px wide, cascading the
 * body image from its top edge at the column's scale and repeating it when the hold is longer.
 */
export function drawNoteBody(ctx: CanvasRenderingContext2D, body: HTMLImageElement, x: number, top: number, w: number, bottom: number): void {
  const scale = w / body.naturalWidth;
  const imgH = body.naturalHeight * scale;
  if (!(imgH > 0) || !(bottom > top)) return;
  for (let y = top; y < bottom; y += imgH) {
    const h = Math.min(imgH, bottom - y);
    ctx.drawImage(body, 0, 0, body.naturalWidth, h / scale, x, y, w, h);
  }
}
