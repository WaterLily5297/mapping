import { describe, expect, it } from 'vitest';
import { AMBER, BUILD, COOL, SIGNAL, rgba } from '../src/ui/palette';

describe('canvas palette', () => {
  it('turns hex colours into rgba strings', () => {
    expect(rgba('#ffd000', 0.5)).toBe('rgba(255,208,0,0.5)');
    expect(rgba('3cc9bd', 1)).toBe('rgba(60,201,189,1)');
    expect(rgba('#fff', 0.25)).toBe('rgba(255,255,255,0.25)');
  });
  it('clamps alpha and rejects non-hex input', () => {
    expect(rgba(SIGNAL, 2)).toBe('rgba(255,208,0,1)');
    expect(rgba(SIGNAL, -1)).toBe('rgba(255,208,0,0)');
    expect(rgba(SIGNAL, NaN)).toBe('rgba(255,208,0,1)');
    expect(() => rgba('pink', 1)).toThrow();
  });
  it('keeps the accents distinct from each other', () => {
    expect(new Set([SIGNAL, AMBER, COOL, BUILD]).size).toBe(4);
  });
});
