/**
 * Chart Lens and Tension Curve storage for the Editor (auv1 PHASE_R §5.6).
 *
 * - Built-in lenses ship as `src/data/lenses/*.json` (MIT) and are read-only.
 * - User lenses live in IndexedDB `maniamap.lenses`; tension curves in IndexedDB
 *   `maniamap.tension`, keyed by the audio SHA-256. Neither is ever uploaded.
 * - Every lens or curve is stored as its canonical file text, so what is saved, exported and
 *   shared are the same bytes. Strict validation and writing are in `analysis/lensformat.ts`.
 *
 * Without IndexedDB (Node tests, locked-down browsers) the stores fall back to memory for the
 * page's lifetime. IndexedDB request errors are rejected to the caller, never swallowed.
 */
import {
  parseLens,
  parseTensionCurve,
  writeLens,
  writeTensionCurve,
  type ChartLens,
  type Parsed,
  type TensionCurveFile,
} from '../analysis/lensformat';
import balancedText from '../data/lenses/balanced.json?raw';
import drumDriveText from '../data/lenses/drum-drive.json?raw';
import slowBuildText from '../data/lenses/slow-build.json?raw';
import vocalAiryText from '../data/lenses/vocal-airy.json?raw';

export * from '../analysis/lensformat';

export interface LensEntry {
  /** `builtin:<file stem>` or `user:<uuid>`. */
  id: string;
  builtin: boolean;
  lens: ChartLens;
  warnings: string[];
}

interface StoredText {
  id: string;
  text: string;
  savedAt: number;
}

const BUILTIN_SOURCES: readonly [string, string][] = [
  ['balanced', balancedText],
  ['vocal-airy', vocalAiryText],
  ['drum-drive', drumDriveText],
  ['slow-build', slowBuildText],
];

/** Built-in lenses, validated once. A broken built-in file is a bug and throws. */
export function builtinLenses(): LensEntry[] {
  return BUILTIN_SOURCES.map(([stem, text]) => {
    const { value, warnings } = parseLens(text);
    return { id: `builtin:${stem}`, builtin: true, lens: value, warnings };
  });
}

export function builtinLensTexts(): readonly [string, string][] {
  return BUILTIN_SOURCES;
}

// ---------------------------------------------------------------- small IndexedDB wrapper

class TextStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly memory = new Map<string, StoredText>();

  constructor(private readonly dbName: string, private readonly storeName: string) {}

  private get hasIdb(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(this.storeName)) req.result.createObjectStore(this.storeName, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error(`cannot open IndexedDB ${this.dbName}`));
      req.onblocked = () => reject(new Error(`IndexedDB ${this.dbName} is blocked by another tab`));
    });
    return this.dbPromise;
  }

  private async run<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(this.storeName, mode);
      const req = op(tx.objectStore(this.storeName));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error(`IndexedDB ${this.dbName} transaction failed`));
      tx.onabort = () => reject(tx.error ?? new Error(`IndexedDB ${this.dbName} transaction aborted`));
    });
  }

  async all(): Promise<StoredText[]> {
    const rows = this.hasIdb ? await this.run('readonly', (s) => s.getAll() as IDBRequest<StoredText[]>) : [...this.memory.values()];
    return rows.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async get(id: string): Promise<StoredText | undefined> {
    if (!this.hasIdb) return this.memory.get(id);
    return this.run('readonly', (s) => s.get(id) as IDBRequest<StoredText | undefined>);
  }

  async put(row: StoredText): Promise<void> {
    if (!this.hasIdb) {
      this.memory.set(row.id, row);
      return;
    }
    await this.run('readwrite', (s) => s.put(row));
  }

  async delete(id: string): Promise<void> {
    if (!this.hasIdb) {
      this.memory.delete(id);
      return;
    }
    await this.run('readwrite', (s) => s.delete(id));
  }
}

const lensDb = new TextStore('maniamap.lenses', 'lenses');
const tensionDb = new TextStore('maniamap.tension', 'curves');

function newUserId(): string {
  return `user:${crypto.randomUUID()}`;
}

// ---------------------------------------------------------------- lenses

/** Built-in lenses first (fixed order), then saved user lenses (newest first). */
export async function listLenses(): Promise<LensEntry[]> {
  const user = (await lensDb.all()).map((row): LensEntry => {
    const { value, warnings } = parseLens(row.text);
    return { id: row.id, builtin: false, lens: value, warnings };
  });
  return [...builtinLenses(), ...user];
}

/**
 * Save a user lens. Validates and writes canonical text first; an invalid lens is rejected
 * with `LensFormatError`. Pass an existing `user:` id to overwrite; built-ins cannot be saved.
 */
export async function saveLens(lens: ChartLens, id?: string): Promise<LensEntry> {
  if (id?.startsWith('builtin:')) throw new Error('Built-in lenses are read-only; duplicate it first.');
  const text = writeLens(lens);
  const { value, warnings } = parseLens(text);
  const row: StoredText = { id: id ?? newUserId(), text, savedAt: Date.now() };
  await lensDb.put(row);
  return { id: row.id, builtin: false, lens: value, warnings };
}

export async function deleteLens(id: string): Promise<void> {
  if (id.startsWith('builtin:')) throw new Error('Built-in lenses cannot be deleted.');
  await lensDb.delete(id);
}

/** Parse a shared lens (file bytes or pasted text) and save it as a new user lens. */
export async function importLens(input: string | Uint8Array): Promise<LensEntry> {
  const parsed = parseLens(input);
  const saved = await saveLens(parsed.value);
  return { ...saved, warnings: [...parsed.warnings] };
}

/** File name and canonical text for download or the clipboard. */
export function exportLens(lens: ChartLens): { fileName: string; text: string } {
  const stem = lens.name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_').trim() || 'lens';
  return { fileName: `${stem}.lens.json`, text: writeLens(lens) };
}

// ---------------------------------------------------------------- tension curves

export async function loadTensionCurve(audioSha256: string): Promise<Parsed<TensionCurveFile> | null> {
  const row = await tensionDb.get(audioSha256);
  return row ? parseTensionCurve(row.text) : null;
}

export async function saveTensionCurve(curve: TensionCurveFile): Promise<void> {
  const text = writeTensionCurve(curve);
  await tensionDb.put({ id: curve.audio_sha256, text, savedAt: Date.now() });
}

export async function deleteTensionCurve(audioSha256: string): Promise<void> {
  await tensionDb.delete(audioSha256);
}

/**
 * Map a curve onto another song (PHASE_R §5.5). Same SHA-256: returned unchanged with no
 * warning. Different SHA-256: returned in normalized time (t = ms / duration_ms) rescaled to the
 * target duration, with a warning the UI must show before using it.
 */
export function retargetTensionCurve(curve: TensionCurveFile, audioSha256: string, durationMs: number): Parsed<TensionCurveFile> {
  if (curve.audio_sha256 === audioSha256 && curve.duration_ms === durationMs) return { value: curve, warnings: [] };
  if (!(durationMs > 0)) throw new Error('Target duration must be > 0 ms.');
  const scale = durationMs / curve.duration_ms;
  const points = curve.points.map(([ms, tau]): [number, number] => [Math.min(durationMs, ms * scale), tau]);
  const value: TensionCurveFile = { ...curve, audio_sha256: audioSha256, duration_ms: durationMs, points };
  writeTensionCurve(value);
  const warnings = curve.audio_sha256 === audioSha256 ? [] : ['This tension curve was made for different audio; it was mapped by normalized time.'];
  return { value, warnings };
}
