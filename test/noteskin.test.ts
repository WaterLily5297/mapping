import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { noteImageFor, noteHeightRatio } from '../src/ui/noteskin';

const layout = (k: number) => Array.from({ length: k }, (_, c) => noteImageFor(c, k));

describe('note skin (Personal Jade)', () => {
  it('uses the skin.ini column layout where the skin defines one', () => {
    expect(layout(4)).toEqual(['note2', 'note1', 'note1', 'note2']);
    expect(layout(7)).toEqual(['note2', 'note1', 'note2', 'noteS', 'note2', 'note1', 'note2']);
    expect(layout(1)).toEqual(['noteS']);
  });
  it('gives every column of 1K-18K an image, mirrored around the centre', () => {
    for (let k = 1; k <= 18; k++) {
      const l = layout(k);
      expect(l).toHaveLength(k);
      expect(l).toEqual([...l].reverse());
      if (k % 2) expect(l[(k - 1) / 2]).toBe('noteS');
    }
    expect(layout(11).join(' ')).toBe('note2 note1 note2 note1 note2 noteS note2 note1 note2 note1 note2');
  });
  it('clamps out-of-range columns and key counts', () => {
    expect(noteImageFor(-3, 4)).toBe('note2');
    expect(noteImageFor(9, 4)).toBe('note2');
    expect(noteImageFor(0, 40)).toBe(noteImageFor(0, 18));
  });
  it('note height follows WidthForNoteHeightScale / ColumnWidth', () => {
    expect(noteHeightRatio(4)).toBeCloseTo((140 / 70) * (82 / 256), 6);
    expect(noteHeightRatio(11)).toBe(noteHeightRatio(10));
    for (let k = 1; k <= 18; k++) expect(noteHeightRatio(k)).toBeGreaterThan(0.3);
  });
  it('bundles exactly the four note images it uses', () => {
    const dir = join(__dirname, '../src/ui/skin/personal-jade');
    for (const f of ['note1.png', 'note2.png', 'noteS.png', 'noteL.png']) {
      const png = readFileSync(join(dir, f));
      expect(png.subarray(1, 4).toString('latin1'), f).toBe('PNG');
    }
    expect(existsSync(join(dir, 'noteT.png'))).toBe(false);
  });
});
