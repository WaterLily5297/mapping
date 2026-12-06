import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  LensFormatError,
  MAX_FILE_BYTES,
  applyLensTension,
  parseLens,
  parseTensionCurve,
  writeLens,
  writeTensionCurve,
  type ChartLens,
} from '../src/analysis/lensformat';
import { formatNumber } from '../src/analysis/strictjson';
import {
  builtinLensTexts,
  builtinLenses,
  deleteLens,
  exportLens,
  importLens,
  listLenses,
  loadTensionCurve,
  retargetTensionCurve,
  saveLens,
  saveTensionCurve,
} from '../src/ui/lensstore';

interface ValidCase { name: string; input: string; expected: string; warnings: number }
interface InvalidCase { name: string; input: string }
const golden = JSON.parse(readFileSync(new URL('./fixtures/lens-golden.json', import.meta.url), 'utf8')) as {
  lens: { valid: ValidCase[]; invalid: InvalidCase[]; unwritable: InvalidCase[] };
  tension: { valid: ValidCase[]; invalid: InvalidCase[] };
};

describe('maniamap.lens v1 golden cases (shared with lens.py)', () => {
  for (const c of golden.lens.valid) {
    it(`accepts ${c.name} and writes the expected bytes`, () => {
      const { value, warnings } = parseLens(c.input);
      expect(warnings.length).toBe(c.warnings);
      expect(writeLens(value)).toBe(c.expected);
      // Bytes in and bytes out behave the same as text.
      expect(writeLens(parseLens(new TextEncoder().encode(c.input)).value)).toBe(c.expected);
    });
  }
  for (const c of golden.lens.invalid) {
    it(`rejects ${c.name}`, () => {
      expect(() => parseLens(c.input)).toThrow(LensFormatError);
    });
  }
  for (const c of golden.lens.unwritable) {
    it(`reads ${c.name} but refuses to write it`, () => {
      const { value } = parseLens(c.input);
      expect(() => writeLens(value)).toThrow(/plain notation/);
    });
  }
});

describe('maniamap.tension v1 golden cases', () => {
  for (const c of golden.tension.valid) {
    it(`accepts ${c.name}`, () => {
      expect(writeTensionCurve(parseTensionCurve(c.input).value)).toBe(c.expected);
    });
  }
  for (const c of golden.tension.invalid) {
    it(`rejects ${c.name}`, () => {
      expect(() => parseTensionCurve(c.input)).toThrow(LensFormatError);
    });
  }
});

describe('lens file rules not expressible as JSON text', () => {
  const base = golden.lens.valid[0].expected;

  it('rejects files over 64 KB and a UTF-8 BOM in bytes, and invalid UTF-8', () => {
    const big = base.replace('"description": "', `"description": "${' '.repeat(MAX_FILE_BYTES)}`);
    expect(() => parseLens(big)).toThrow(/larger than/);
    const bytes = new TextEncoder().encode(base);
    expect(() => parseLens(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]))).toThrow(/byte order mark/);
    expect(() => parseLens(new Uint8Array([...bytes.slice(0, 20), 0xff, ...bytes.slice(20)]))).toThrow(/UTF-8/);
  });

  it('never writes an invalid lens', () => {
    const lens = parseLens(base).value;
    const broken: ChartLens = { ...lens, candidates: 0 };
    expect(() => writeLens(broken)).toThrow(LensFormatError);
  });

  it('number formatting matches Python repr rules or refuses', () => {
    expect(formatNumber(1)).toBe('1');
    expect(formatNumber(-0)).toBe('0');
    expect(formatNumber(0.1)).toBe('0.1');
    expect(formatNumber(0.0001)).toBe('0.0001');
    expect(() => formatNumber(0.00005)).toThrow();
    expect(() => formatNumber(1e16)).toThrow();
  });
});

describe('built-in lenses', () => {
  it('are valid and stored in canonical form', () => {
    for (const [stem, text] of builtinLensTexts()) {
      expect(writeLens(parseLens(text).value), stem).toBe(text);
    }
    expect(builtinLenses().map((l) => l.id)).toEqual(['builtin:balanced', 'builtin:vocal-airy', 'builtin:drum-drive', 'builtin:slow-build']);
  });
});

describe('lens store (memory fallback without IndexedDB)', () => {
  it('saves, lists, exports, imports and deletes user lenses', async () => {
    const lens = parseLens(golden.lens.valid[0].input).value;
    const saved = await saveLens({ ...lens, name: 'Mine' });
    expect(saved.id.startsWith('user:')).toBe(true);
    const { fileName, text } = exportLens(saved.lens);
    expect(fileName).toBe('Mine.lens.json');
    const again = await importLens(text);
    const list = await listLenses();
    expect(list.filter((l) => !l.builtin).map((l) => l.id).sort()).toEqual([saved.id, again.id].sort());
    await expect(saveLens(lens, 'builtin:balanced')).rejects.toThrow(/read-only/);
    await deleteLens(saved.id);
    await deleteLens(again.id);
    expect((await listLenses()).every((l) => l.builtin)).toBe(true);
  });

  it('stores tension curves by audio hash and retargets with a warning', async () => {
    const curve = parseTensionCurve(golden.tension.valid[0].input).value;
    await saveTensionCurve(curve);
    expect((await loadTensionCurve(curve.audio_sha256))?.value).toEqual(curve);
    expect(await loadTensionCurve('f'.repeat(64))).toBeNull();
    const moved = retargetTensionCurve(curve, 'b'.repeat(64), curve.duration_ms * 2);
    expect(moved.warnings.length).toBe(1);
    expect(moved.value.points[1]).toEqual([64000, 0.8]);
    expect(retargetTensionCurve(curve, curve.audio_sha256, curve.duration_ms).warnings).toEqual([]);
  });
});

describe('applyLensTension', () => {
  it('applies floor/gain/contrast around the mean and clips', () => {
    const t = { mode: 'auto' as const, gain: 1, contrast: 2, floor: 0, shape: null };
    expect(Array.from(applyLensTension([0.5, 1, 1.5], [0, 1, 2], 3, t))).toEqual([0, 1, 1.5]);
    const flat = { ...t, contrast: 0, floor: 0.1, gain: 0.5 };
    expect(Array.from(applyLensTension([0, 2], [0, 1], 2, flat))).toEqual([0.6, 0.6]);
  });

  it('uses the shape sampled at normalized time in shape mode', () => {
    const t = { mode: 'shape' as const, gain: 1, contrast: 1, floor: 0, shape: [[0, 0], [1, 1]] as [number, number][] };
    expect(Array.from(applyLensTension([9, 9, 9], [0, 500, 1000], 1000, t))).toEqual([0, 0.5, 1]);
  });
});
