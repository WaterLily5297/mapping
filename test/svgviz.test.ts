import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeNote } from '../src/core/beatmap';
import {
  handOf, isCoop, patternPreviewSvg, difficultyCurveSvg, radarSvg, barsSvg, targetVsActualSvg, withinTarget,
  sectionTimelineSvg, timeAtX, handSplitSvg, emptyStateSvg,
} from '../src/ui/svgviz';
import { ICONS, icon, starTextHtml, starBadgeHtml } from '../src/ui/icons';
import { stageChipsHtml, issueSummary } from '../src/ui/paramui';
import { buildPatternExample, moveBoundary, SECTION_PATTERNS, type SectionSpec } from '../src/ai/sections';

const root = join(__dirname, '..');
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
/** a cheap well-formedness check: every opened element is closed (self-closing counts) */
function balanced(svg: string): boolean {
  const stack: string[] = [];
  for (const m of svg.matchAll(/<(\/?)([a-zA-Z]+)([^>]*?)(\/?)>/g)) {
    const [, close, name, , self] = m;
    if (self) continue;
    if (close) { if (stack.pop() !== name) return false; } else stack.push(name);
  }
  return stack.length === 0;
}

describe('hands', () => {
  it('splits 1K..10K into two hands (odd middle shared up to 9K) and 11K..18K into four', () => {
    expect(handOf(0, 1)).toBe(0);
    expect([0, 1, 2, 3].map((c) => handOf(c, 4))).toEqual([0, 0, 1, 1]);
    expect([0, 1, 2, 3, 4, 5, 6].map((c) => handOf(c, 7))).toEqual([0, 0, 0, -1, 1, 1, 1]);
    expect(handOf(4, 10)).toBe(0);
    expect(handOf(5, 10)).toBe(1);
    for (let K = 11; K <= 18; K++) {
      expect(isCoop(K)).toBe(true);
      const hands = new Set(Array.from({ length: K }, (_, c) => handOf(c, K)));
      expect([...hands].sort()).toEqual([0, 1, 2, 3]);
      // player 1 hands only on the first half
      const half = Math.floor(K / 2);
      for (let c = 0; c < K; c++) expect(handOf(c, K) < 2).toBe(c < half);
    }
    expect(isCoop(10)).toBe(false);
  });
});

describe('pattern preview SVG', () => {
  it('draws every preset in 1K..18K with lanes, numbers and one head per note', () => {
    for (const p of SECTION_PATTERNS) {
      for (const K of [1, 4, 7, 10, 12, 18]) {
        const notes = buildPatternExample(p.id, K);
        const svg = patternPreviewSvg(notes, K, { tMin: 200, tSpan: 3200 });
        expect(balanced(svg)).toBe(true);
        expect(svg).toMatch(/^<svg class="viz viz-pattern" viewBox="0 0 /);
        expect(count(svg, /class="pv-lane/g)).toBe(K);
        expect(count(svg, /class="pv-head/g)).toBe(notes.length);
        expect(count(svg, /class="pv-ln"/g)).toBe(notes.filter((n) => n.endTime !== undefined).length);
        expect(count(svg, /class="pv-coop"/g)).toBe(K > 10 ? 1 : 0);
        expect(svg.includes('P1') && svg.includes('P2')).toBe(K > 10);
        if (!notes.length) expect(svg).toContain('Break');
        expect(svg).not.toMatch(/NaN|undefined/);
      }
    }
  });
  it('connects chord notes and labels lanes', () => {
    const svg = patternPreviewSvg([makeNote(500, 0), makeNote(500, 3), makeNote(900, 1, 1400)], 4);
    expect(count(svg, /class="pv-chord"/g)).toBe(1);
    expect(svg).toContain('2-note chord');
    expect(svg).toContain('long note');
    for (const n of ['1', '2', '3', '4']) expect(svg).toContain(`>${n}</text>`);
  });
  it('escapes titles', () => {
    expect(patternPreviewSvg([], 4, { title: '<b>"x"</b>' })).toContain('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
  });
});

describe('charts', () => {
  it('difficulty curve: area + line, target band, sections and a hover cursor', () => {
    const svg = difficultyCurveSvg([1, 2, 3, 2, 1], { durationMs: 10000, stars: 4, target: { stars: 4, tolerance: 0.2 }, sections: [{ t0: 0, t1: 5000 }, { t0: 5000, t1: 6000, isBreak: true }] });
    expect(balanced(svg)).toBe(true);
    expect(svg).toContain('cv-area');
    expect(svg).toContain('cv-target');
    expect(count(svg, /class="cv-sec"/g)).toBe(2);
    expect(count(svg, /class="cv-break"/g)).toBe(1);
    expect(svg).toContain('cv-hover');
    expect(difficultyCurveSvg([], { durationMs: 0, stars: 0 })).not.toMatch(/NaN/);
  });
  it('radar: one spoke, label and dot per axis; target polygon only when given', () => {
    const axes = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((l, i) => ({ label: l, value: i * 5 }));
    const plain = radarSvg(axes, { max: 40 });
    expect(balanced(plain)).toBe(true);
    expect(count(plain, /class="rd-spoke"/g)).toBe(7);
    expect(count(plain, /class="rd-dot"/g)).toBe(7);
    expect(plain).not.toContain('rd-target');
    expect(radarSvg(axes.map((a) => ({ ...a, target: 20 })), { max: 40 })).toContain('rd-target');
  });
  it('bars clamp to the track and show targets', () => {
    const svg = barsSvg([{ label: 'x', value: 150, max: 100 }, { label: 'y', value: 20, max: 100, target: 50 }], { width: 300, labelW: 100, valueW: 40 });
    expect(balanced(svg)).toBe(true);
    const widths = [...svg.matchAll(/class="br-fill" x="\d+" y="[\d.]+" width="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(widths[0]).toBe(152);
    expect(count(svg, /br-target/g)).toBe(1);
  });
  it('target vs result marks rows inside / outside their band', () => {
    const rows = [
      { label: 'Stars', actual: 4.05, target: 4, lo: 3.9, hi: 4.1, min: 0, max: 6 },
      { label: 'NPS', actual: 12, lo: 3, hi: 10, min: 0, max: 15 },
    ];
    expect(rows.map(withinTarget)).toEqual([true, false]);
    const svg = targetVsActualSvg(rows);
    expect(balanced(svg)).toBe(true);
    expect(count(svg, /tv-ok/g)).toBe(1);
    expect(count(svg, /tv-off/g)).toBe(1);
    expect(svg).toContain('4.05 / 4.00');
  });
});

describe('section timeline', () => {
  const secs = [
    { id: 'a', t0: 0, t1: 20000, mood: 'Calm', isBreak: false, label: 'Intro', stars: 2 },
    { id: 'b', t0: 20000, t1: 26000, mood: 'Break', isBreak: true, label: 'Break' },
    { id: 'c', t0: 26000, t1: 60000, mood: 'Climax', isBreak: false, label: 'Chorus', stars: 5, issue: 'warn' as const },
  ];
  it('draws sections, a hatched break, handles between neighbours, issues and a playhead', () => {
    const svg = sectionTimelineSvg(secs, 60000, { width: 600, selectedId: 'c', playheadMs: 30000 });
    expect(balanced(svg)).toBe(true);
    expect(count(svg, /data-sec="/g)).toBe(3);
    expect(count(svg, /data-boundary="/g)).toBe(2);
    expect(svg).toContain('fill="url(#tl-hatch)"');
    expect(svg).toContain('tl-sel');
    expect(svg).toContain('tl-issue-warn');
    expect(svg).toMatch(/class="tl-playhead" x1="300"/);
  });
  it('timeAtX maps back to time and clamps', () => {
    expect(timeAtX(150, 600, 60000)).toBe(15000);
    expect(timeAtX(-5, 600, 60000)).toBe(0);
    expect(timeAtX(9999, 600, 60000)).toBe(60000);
  });
  it('moveBoundary moves both neighbours and keeps a minimum length', () => {
    const plan = secs.map((s) => ({ ...s, enabled: true, pattern: 'auto' })) as unknown as SectionSpec[];
    const moved = moveBoundary(plan, 0, 15000);
    expect(moved[0].t1).toBe(15000);
    expect(moved[1].t0).toBe(15000);
    expect(plan[0].t1).toBe(20000);
    expect(moveBoundary(plan, 0, 25900)[1].t0).toBe(25500);
    expect(moveBoundary(plan, 0, -100)[0].t1).toBe(500);
  });
});

describe('hand split + decoration', () => {
  it('one lane rect per key, a co-op line from 11K', () => {
    for (const K of [1, 4, 7, 11, 18]) {
      const svg = handSplitSvg(K);
      expect(balanced(svg)).toBe(true);
      expect(count(svg, /class="hs-lane/g)).toBe(K);
      expect(count(svg, /hs-coop/g)).toBe(K > 10 ? 1 : 0);
    }
    expect(balanced(emptyStateSvg())).toBe(true);
  });
});

describe('icons', () => {
  it('every icon name has a symbol in the sprite', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    for (const n of ICONS) expect(html, n).toContain(`<symbol id="i-${n}"`);
  });
  it('markup: decorative by default, labelled with a title', () => {
    expect(icon('star')).toBe('<svg class="ic ic-star" aria-hidden="true"><use href="#i-star"/></svg>');
    expect(icon('x', { title: 'Remove "a"' })).toContain('aria-label="Remove &quot;a&quot;"');
    expect(starBadgeHtml(3.456)).toContain('3.46');
    expect(starTextHtml('<b> 4.20★')).toBe('&lt;b&gt; 4.20<svg class="ic star-ic inline" role="img" aria-label="stars"><use href="#i-star"/></svg>');
  });
  it('the UI uses no Unicode glyphs or emoji as icons', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    // the play/pause/undo/redo/refresh/close/check/arrow glyphs that used to be buttons and badges
    expect(html).not.toMatch(/[▶◀⏸↻↶↷✕✓⚠❚]/u);
    for (const f of ['main.ts', 'sectionpanel.ts', 'studio.ts', 'compose.ts', 'timingdesign.ts', 'phrasespanel.ts', 'sourcespanel.ts']) {
      const src = readFileSync(join(root, 'src/ui', f), 'utf8');
      expect(src, f).not.toMatch(/textContent = '[▶◀⏸↻↶↷✕✓⚠❚×]/u);
      expect(src, f).not.toMatch(/[▶◀⏸↻↶↷✕✓⚠❚]/u);
    }
  });
});

describe('parameter UI', () => {
  it('stage chips name where a setting acts', () => {
    const h = stageChipsHtml(['pre-inference', 'post-process']);
    expect(h).toContain('stage-pre-inference');
    expect(h).toContain('Model');
    expect(h).toContain('Post');
  });
  it('issue summary counts warnings and notes', () => {
    const w = { code: 'x', severity: 'warn' as const, stage: 'post-process' as const, params: [], message: '', resolution: '' };
    expect(issueSummary([]).severity).toBe('none');
    expect(issueSummary([w, { ...w, severity: 'info' }]).text).toBe('1 conflict resolved · 1 note');
  });
});
