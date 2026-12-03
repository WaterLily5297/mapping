/**
 * Browser-local persistence for user-saved Pattern Reference Library entries.
 * Uses IndexedDB (`maniamap.pattern-refs`) with automatic fallback to `localStorage` or memory
 * so it works reliably across desktop browsers and headless CI. User snippets stay strictly local
 * and are never committed to the repository.
 */
import { unzipSync, strFromU8 } from 'fflate';
import { parseOsu } from '../core/beatmap';
import {
  extractReferenceFromNotes,
  type PatternCategory,
  type PatternReference,
} from '../analysis/patternlib';

const DB_NAME = 'maniamap.pattern-refs';
const STORE_NAME = 'refs';
const LS_KEY = 'maniamap.pattern-refs.v1';

let memFallback: PatternReference[] = [];

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readLs(): PatternReference[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [...memFallback];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isValidRef) : [];
  } catch {
    return [...memFallback];
  }
}

function writeLs(refs: PatternReference[]): void {
  memFallback = [...refs];
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(refs));
  } catch {
    /* storage quota or unavailable */
  }
}

function isValidRef(x: unknown): x is PatternReference {
  if (!x || typeof x !== 'object') return false;
  const r = x as Partial<PatternReference>;
  return typeof r.id === 'string' && typeof r.name === 'string' && Array.isArray(r.notes) && typeof r.nativeKeys === 'number';
}

export async function listUserRefs(): Promise<PatternReference[]> {
  const db = await openDb();
  if (!db) return readLs().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (Array.isArray(req.result) ? req.result : []).filter(isValidRef);
        rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        resolve(rows);
      };
      req.onerror = () => resolve(readLs());
    } catch {
      resolve(readLs());
    }
  });
}

export async function saveUserRef(ref: PatternReference): Promise<PatternReference> {
  const clean: PatternReference = { ...ref, source: 'user', createdAt: ref.createdAt ?? Date.now() };
  const db = await openDb();
  if (!db) {
    const all = readLs().filter((x) => x.id !== clean.id);
    all.unshift(clean);
    writeLs(all);
    return clean;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(clean);
      tx.oncomplete = () => resolve(clean);
      tx.onerror = () => {
        const all = readLs().filter((x) => x.id !== clean.id);
        all.unshift(clean);
        writeLs(all);
        resolve(clean);
      };
    } catch {
      resolve(clean);
    }
  });
}

export async function deleteUserRef(id: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    writeLs(readLs().filter((x) => x.id !== id));
    return;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function exportUserRefsJson(refs: readonly PatternReference[]): string {
  return JSON.stringify(
    {
      schema: 'maniamap.pattern-refs.v1',
      exportedAt: new Date().toISOString(),
      references: refs.filter((r) => r.source === 'user'),
    },
    null,
    2,
  );
}

export async function importUserRefsJson(text: string): Promise<PatternReference[]> {
  const parsed = JSON.parse(text);
  const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.references) ? parsed.references : [];
  const saved: PatternReference[] = [];
  for (const item of rawList) {
    if (!isValidRef(item)) continue;
    saved.push(await saveUserRef({ ...item, source: 'user' }));
  }
  return saved;
}

/**
 * Import a local `.osu` or `.osz` file and extract its densest representative 4-beat phrase
 * into a user `PatternReference` (strictly local in the browser; never uploaded or committed).
 */
export async function importChartFileToRef(
  fileName: string,
  bytes: Uint8Array,
  category?: PatternCategory,
): Promise<PatternReference> {
  let osuText = '';
  let label = fileName.replace(/\.(osu|osz)$/i, '');
  if (/\.osz$/i.test(fileName)) {
    const files = unzipSync(bytes);
    const osuNames = Object.keys(files).filter((k) => /\.osu$/i.test(k)).sort();
    if (!osuNames.length) throw new Error('No .osu file found inside this .osz archive.');
    osuText = strFromU8(files[osuNames[0]]);
    label = osuNames[0].replace(/\.osu$/i, '');
  } else {
    osuText = strFromU8(bytes);
  }
  const map = parseOsu(osuText);
  if (!map.notes.length) throw new Error('The selected chart has no notes.');

  // Pick a representative active 4-beat window (around the 65th percentile density window)
  const firstT = map.notes[0].time;
  const lastT = map.notes[map.notes.length - 1].time;
  const winMs = 2400;
  let bestSlice = map.notes.slice(0, Math.min(32, map.notes.length));
  let bestScore = -1;
  const stepMs = Math.max(800, Math.floor((lastT - firstT) / 24));
  for (let t = firstT; t <= lastT; t += stepMs) {
    const slice = map.notes.filter((n) => n.time >= t && n.time < t + winMs);
    if (slice.length < 4) continue;
    const cols = new Set(slice.map((n) => n.column)).size;
    const sc = slice.length + cols * 2;
    if (sc > bestScore) { bestScore = sc; bestSlice = slice; }
  }
  const title = map.metadata.get('Title') || label;
  const ver = map.metadata.get('Version');
  const ref = extractReferenceFromNotes(bestSlice, map, {
    name: ver ? `${title} [${ver}]` : title,
    category,
  });
  return saveUserRef(ref);
}
