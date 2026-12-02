import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../scripts/bench/real-audio/manifest.json', import.meta.url), 'utf8'));
const baseline = JSON.parse(readFileSync(new URL('../scripts/bench/real-audio/baseline.json', import.meta.url), 'utf8'));
const runtime = JSON.parse(readFileSync(new URL('../scripts/desktop/node-runtime.json', import.meta.url), 'utf8'));
const signoff = readFileSync(new URL('../docs/real-audio-signoff.md', import.meta.url), 'utf8');

describe('real-audio benchmark manifest', () => {
  it('pins the source to a full commit', () => {
    expect(manifest.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.source.urlTemplate).toContain(manifest.source.commit);
  });

  it('lists only open licences that allow redistribution and commercial use', () => {
    for (const t of manifest.tracks) {
      expect(['CC-BY-3.0', 'CC-BY-4.0', 'CC0-1.0', 'PDM-1.0'], t.id).toContain(t.license);
      expect(t.license, t.id).not.toMatch(/NC|ND/);
      expect(t.licenseUrl, t.id).toMatch(/^https:\/\/creativecommons\.org\//);
      expect(t.origin, t.id).toMatch(/^https:\/\//);
      expect(t.artist.length, t.id).toBeGreaterThan(0);
    }
  });

  it('pins every file by SHA-256 and has unique ids', () => {
    const ids = new Set<string>();
    for (const t of manifest.tracks) {
      expect(t.sha256, t.id).toMatch(/^[0-9a-f]{64}$/);
      expect(ids.has(t.id)).toBe(false);
      ids.add(t.id);
      if (t.layout === 'stems') expect(t.stems).toHaveLength(t.channels);
    }
  });

  it('has a baseline for every track and credits every track in the sign-off page', () => {
    for (const t of manifest.tracks) {
      expect(Object.keys(baseline.tracks[t.id] ?? {}).sort(), t.id).toEqual(['22050/4K', '22050/7K', '44100/4K', '44100/7K']);
      expect(signoff, t.id).toContain(`| ${t.id} |`);
    }
  });
});

describe('desktop package runtime pin', () => {
  it('pins one official Node.js build per target by SHA-256', () => {
    expect(runtime.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Number(runtime.version.split('.')[0])).toBeGreaterThanOrEqual(20);
    expect(runtime.baseUrl).toBe(`https://nodejs.org/dist/v${runtime.version}/`);
    for (const target of ['linux-x64', 'win-x64']) {
      const f = runtime.files[target];
      expect(f.name).toContain(`node-v${runtime.version}-${target}`);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
