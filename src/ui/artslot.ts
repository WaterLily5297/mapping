/**
 * The Generate screen's artwork slot: maniamap ships no character art; the player picks their own
 * picture. It is read locally, kept in this browser (IndexedDB) so it is there next time, and never
 * uploaded. Framing presets set the focal point for the landing crop, the narrow-window crop and the
 * small round badges (result heading, editor timing panel).
 */
const DB = 'maniamap-art', STORE = 'art', KEY = 'current', FRAMING_KEY = 'maniamap.art.framing';
export type Framing = 'left' | 'center' | 'right' | 'face';
export const FOCAL: Record<Framing, [number, number]> = { left: [22, 40], center: [50, 40], right: [78, 40], face: [50, 12] };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function dbDo<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  try {
    const db = await openDb();
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch { return undefined; }
}

export function initArtSlot(): void {
  const slot = document.getElementById('st-empty');
  const img = document.getElementById('art-img') as HTMLImageElement | null;
  const file = document.getElementById('art-file') as HTMLInputElement | null;
  if (!slot || !img || !file) return;
  let url: string | null = null, name = '';
  let framing: Framing = 'center';
  try { const f = localStorage.getItem(FRAMING_KEY) as Framing | null; if (f && f in FOCAL) framing = f; } catch { /* no storage */ }

  const mark = '<svg class="art-mark" aria-hidden="true"><use href="#i-mark"/></svg>';
  const render = () => {
    const has = !!url, [fx, fy] = FOCAL[framing];
    slot.classList.toggle('has-art', has);
    img.hidden = !has;
    if (has) { img.src = url!; img.style.objectPosition = `${fx}% ${fy}%`; }
    document.getElementById('art-empty')!.hidden = has;
    document.getElementById('art-bar')!.hidden = !has;
    slot.setAttribute('aria-label', has ? `Your artwork: ${name}` : 'Your artwork (empty)');
    slot.querySelectorAll<HTMLInputElement>('input[name=art-framing]').forEach((i) => { i.checked = i.value === framing; });
    // small round crops elsewhere: the head of the picture, or the app mark when there is none
    for (const el of document.querySelectorAll<HTMLElement>('[data-art-badge]')) {
      el.innerHTML = has ? `<img alt="" src="${url}" style="object-position:${FOCAL.face[0]}% ${FOCAL.face[1]}%">` : mark;
    }
  };
  const show = (blob: Blob, n: string) => {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob); name = n;
    render();
  };
  const load = (f: File | undefined) => {
    const hint = document.getElementById('art-hint')!;
    if (!f || !/^image\/(png|jpeg|webp|gif|avif)$/.test(f.type)) { hint.textContent = 'Choose a PNG, JPG or WebP picture.'; return; }
    hint.textContent = '';
    show(f, f.name);
    void dbDo('readwrite', (s) => s.put({ blob: f, name: f.name }, KEY));
  };
  const remove = () => {
    if (url) URL.revokeObjectURL(url);
    url = null; name = '';
    void dbDo('readwrite', (s) => s.delete(KEY));
    render();
    document.getElementById('art-choose')?.focus();
  };

  for (const id of ['art-choose', 'art-replace']) document.getElementById(id)?.addEventListener('click', () => file.click());
  file.addEventListener('change', () => { load(file.files?.[0]); file.value = ''; });
  document.getElementById('art-remove')?.addEventListener('click', remove);
  slot.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); slot.classList.add('over'); } });
  slot.addEventListener('dragleave', () => slot.classList.remove('over'));
  slot.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    slot.classList.remove('over');
    // only pictures are artwork: songs dropped here go on to the song import
    if (!f || !f.type.startsWith('image/')) return;
    e.preventDefault(); e.stopPropagation();
    load(f);
  });
  slot.querySelectorAll<HTMLInputElement>('input[name=art-framing]').forEach((i) => i.addEventListener('change', () => {
    framing = i.value as Framing;
    try { localStorage.setItem(FRAMING_KEY, framing); } catch { /* no storage */ }
    render();
  }));
  render();
  void dbDo<{ blob: Blob; name: string }>('readonly', (s) => s.get(KEY)).then((v) => { if (v?.blob) show(v.blob, v.name); });
}
