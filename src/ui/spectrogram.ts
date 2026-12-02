/**
 * Synced spectrogram + stereo-pan overlay for the Compose workbench (read-only diagnostics).
 *
 * The pure part (computeSpectrogram, panColor) has no DOM and is unit tested. The drawing part
 * paints a log-frequency spectrogram where brightness is level and hue is the stereo position of
 * that time–frequency cell, with the Strict Vibe v2 events on top and a pan strip below that shows
 * each event's position against the K lane boundaries. It only reads the trace; it never changes it.
 */
import { fftInPlace } from '../automap/analysis';
import type { SoundEvent, VibeTrace } from '../vibe/types';

export interface Spectrogram {
  t0Ms: number;
  t1Ms: number;
  cols: number;
  rows: number;
  /** lower edge of each row (Hz), log spaced, length rows + 1 */
  edgesHz: Float64Array;
  /** level in dB per cell, column-major: db[c * rows + r]; row 0 is the lowest frequency */
  db: Float32Array;
  /** stereo position per cell, -1 (left) … 1 (right); 0 for mono input */
  pan: Float32Array;
  /** loudest cell in dB, for display normalisation */
  maxDb: number;
}

export interface SpectrogramOptions {
  fftSize?: number;
  rows?: number;
  fMinHz?: number;
  fMaxHz?: number;
}

const hann = new Map<number, Float64Array>();
function hannWindow(n: number): Float64Array {
  let w = hann.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    hann.set(n, w);
  }
  return w;
}

/**
 * Short-time spectrum of [t0Ms, t1Ms) at `cols` evenly spaced frames, binned onto `rows` log-spaced
 * frequency bands. Left and right go through one complex FFT (L real, R imaginary) and are split
 * with the conjugate-symmetry identity, so the per-cell pan costs no extra transform.
 */
export function computeSpectrogram(
  left: Float32Array,
  right: Float32Array | null,
  rate: number,
  t0Ms: number,
  t1Ms: number,
  cols: number,
  opts: SpectrogramOptions = {},
): Spectrogram {
  const N = opts.fftSize ?? 2048;
  const rows = Math.max(8, Math.round(opts.rows ?? 160));
  const fMin = Math.max(rate / N, opts.fMinHz ?? 30);
  const fMax = Math.min(rate / 2, opts.fMaxHz ?? 11000);
  cols = Math.max(1, Math.round(cols));
  const edgesHz = new Float64Array(rows + 1);
  for (let r = 0; r <= rows; r++) edgesHz[r] = fMin * Math.pow(fMax / fMin, r / rows);
  // FFT bin range for every row; a row narrower than one bin uses the bin nearest its centre
  const binLo = new Int32Array(rows), binHi = new Int32Array(rows);
  for (let r = 0; r < rows; r++) {
    const lo = Math.ceil((edgesHz[r] * N) / rate), hi = Math.floor((edgesHz[r + 1] * N) / rate);
    if (hi >= lo) { binLo[r] = lo; binHi[r] = hi; }
    else { const mid = Math.round((Math.sqrt(edgesHz[r] * edgesHz[r + 1]) * N) / rate); binLo[r] = binHi[r] = mid; }
  }
  const db = new Float32Array(cols * rows), pan = new Float32Array(cols * rows);
  const re = new Float64Array(N), im = new Float64Array(N), pl = new Float64Array(N / 2 + 1), pr = new Float64Array(N / 2 + 1);
  const w = hannWindow(N), n = left.length, span = Math.max(1e-9, t1Ms - t0Ms);
  let maxDb = -Infinity;
  for (let c = 0; c < cols; c++) {
    const centre = Math.round(((t0Ms + ((c + 0.5) * span) / cols) * rate) / 1000);
    const start = centre - N / 2;
    for (let i = 0; i < N; i++) {
      const j = start + i, inside = j >= 0 && j < n;
      re[i] = inside ? left[j] * w[i] : 0;
      im[i] = inside && right ? right[j] * w[i] : 0;
    }
    fftInPlace(re, im);
    for (let k = 0; k <= N / 2; k++) {
      const k2 = (N - k) % N;
      // X_L = (Z[k] + conj Z[N-k]) / 2, X_R = (Z[k] - conj Z[N-k]) / 2i
      const lr = (re[k] + re[k2]) / 2, li = (im[k] - im[k2]) / 2;
      const rr = (im[k] + im[k2]) / 2, ri = (re[k2] - re[k]) / 2;
      pl[k] = lr * lr + li * li;
      pr[k] = rr * rr + ri * ri;
    }
    for (let r = 0; r < rows; r++) {
      let sl = 0, sr = 0;
      for (let k = binLo[r]; k <= binHi[r]; k++) { sl += pl[k]; sr += pr[k]; }
      const cnt = binHi[r] - binLo[r] + 1;
      const p = (right ? sl + sr : 2 * sl) / cnt;
      const v = 10 * Math.log10(p + 1e-12);
      db[c * rows + r] = v;
      pan[c * rows + r] = right && sl + sr > 1e-14 ? (sr - sl) / (sr + sl) : 0;
      if (v > maxDb) maxDb = v;
    }
  }
  return { t0Ms, t1Ms, cols, rows, edgesHz, db, pan, maxDb: Number.isFinite(maxDb) ? maxDb : 0 };
}

/** Row index (fractional) of a frequency, or -1 when it is outside the spectrogram. */
export function rowOfHz(s: Spectrogram, hz: number): number {
  const lo = s.edgesHz[0], hi = s.edgesHz[s.rows];
  if (!(hz >= lo && hz <= hi)) return -1;
  return (Math.log(hz / lo) / Math.log(hi / lo)) * s.rows;
}

/**
 * Cell colour: brightness from level over a `rangeDb` window under the loudest cell; hue from the
 * stereo position when `byPan` (left blue, centre neutral, right orange), otherwise a single warm scale.
 */
export function panColor(levelDb: number, maxDb: number, pan: number, byPan: boolean, rangeDb = 72): [number, number, number] {
  const v = Math.max(0, Math.min(1, (levelDb - (maxDb - rangeDb)) / rangeDb));
  const lum = Math.pow(v, 1.6);
  if (!byPan) return [Math.round(255 * Math.min(1, lum * 1.25)), Math.round(255 * lum * 0.85), Math.round(255 * Math.min(1, lum * 0.55 + 0.05 * v))];
  const side = Math.max(-1, Math.min(1, pan)), s = Math.abs(side);
  // neutral grey for centred energy, blending towards blue (left) or orange (right)
  const tint: [number, number, number] = side < 0 ? [70, 150, 255] : [255, 150, 60];
  const base = 225;
  return [0, 1, 2].map((i) => Math.round(lum * (base * (1 - s) + tint[i] * s))) as [number, number, number];
}

// ------------------------------------------------------------------ drawing (DOM)

export interface SpectroView {
  /** spectrogram canvas (time × log frequency) */
  canvas: HTMLCanvasElement;
  /** stereo-pan strip canvas (time × pan with lane boundaries) */
  panStrip: HTMLCanvasElement;
  readout: HTMLElement;
}

export interface SpectroSource {
  left: Float32Array;
  right: Float32Array | null;
  rate: number;
  key: string;
}

/** Keeps the computed image for a window and repaints the playhead and overlays cheaply. */
export class SpectroController {
  private image: HTMLCanvasElement | null = null;
  private spec: Spectrogram | null = null;
  private specKey = '';
  private trace: VibeTrace | null = null;
  private keys = 4;
  selectedEventId: string | null = null;
  byPan = true;
  showEvents = true;
  /** 'scope' shows the whole preview scope, 'follow' a window that pages with the playhead */
  mode: 'scope' | 'follow' = 'scope';
  followMs = 6000;
  private scope: { lo: number; hi: number } = { lo: 0, hi: 1 };
  private view: { lo: number; hi: number } = { lo: 0, hi: 1 };

  constructor(private v: SpectroView, private source: () => SpectroSource | null, private seek: (ms: number) => void) {
    const toTime = (e: MouseEvent, el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return this.view.lo + ((e.clientX - r.left) / Math.max(1, r.width)) * (this.view.hi - this.view.lo);
    };
    for (const el of [v.canvas, v.panStrip]) {
      el.addEventListener('click', (e) => this.seek(Math.max(0, Math.round(toTime(e, el)))));
    }
    v.canvas.addEventListener('mousemove', (e) => {
      const s = this.spec; if (!s) return;
      const r = v.canvas.getBoundingClientRect();
      const t = toTime(e, v.canvas);
      const col = Math.floor(((t - s.t0Ms) / Math.max(1, s.t1Ms - s.t0Ms)) * s.cols);
      const row = Math.floor((1 - (e.clientY - r.top) / Math.max(1, r.height)) * s.rows);
      if (col < 0 || col >= s.cols || row < 0 || row >= s.rows) return;
      const hz = Math.sqrt(s.edgesHz[row] * s.edgesHz[row + 1]);
      const i = col * s.rows + row;
      v.readout.textContent = `${(t / 1000).toFixed(3)} s · ${hz < 1000 ? hz.toFixed(1) + ' Hz' : (hz / 1000).toFixed(2) + ' kHz'} · ${(s.db[i] - s.maxDb).toFixed(1)} dB · pan ${s.pan[i] >= 0 ? '+' : ''}${s.pan[i].toFixed(2)}`;
    });
  }

  setData(scope: { lo: number; hi: number }, trace: VibeTrace | null, keys: number) {
    this.scope = scope;
    this.trace = trace;
    this.keys = keys;
    this.selectedEventId = null;
    this.specKey = '';
    this.view = { ...scope };
  }

  /** current window shown, in ms */
  get window() { return { ...this.view }; }

  /** Repaint at playhead `nowMs`. Recomputes the spectrum only when the window changes. */
  render(nowMs: number) {
    const src = this.source();
    if (!src) return;
    let lo = this.scope.lo, hi = this.scope.hi;
    if (this.mode === 'follow') {
      const w = Math.min(this.followMs, Math.max(500, hi - lo));
      // page with the playhead: a new window starts when the playhead leaves the current one
      const page = Math.floor((Math.max(lo, nowMs) - lo) / (w * 0.8));
      lo = Math.min(Math.max(this.scope.lo, hi - w), this.scope.lo + page * w * 0.8);
      hi = lo + w;
    }
    this.view = { lo, hi };
    const cssW = Math.max(200, Math.round(this.v.canvas.clientWidth || 800));
    const key = `${src.key}|${lo}|${hi}|${cssW}|${this.byPan}`;
    if (key !== this.specKey) {
      this.specKey = key;
      const cols = Math.min(1400, cssW);
      this.spec = computeSpectrogram(src.left, src.right, src.rate, lo, hi, cols, { rows: 160 });
      this.image = paintImage(this.spec, this.byPan);
    }
    this.paint(nowMs);
  }

  private paint(nowMs: number) {
    const { canvas, panStrip } = this.v;
    const s = this.spec, img = this.image;
    if (!s || !img) return;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const W = Math.max(200, Math.round(canvas.clientWidth || 800)), H = Math.max(60, Math.round(canvas.clientHeight || 180));
    canvas.width = W * dpr; canvas.height = H * dpr;
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.imageSmoothingEnabled = true;
    g.drawImage(img, 0, 0, W, H);
    const x = (t: number) => ((t - this.view.lo) / Math.max(1, this.view.hi - this.view.lo)) * W;
    const y = (hz: number) => { const r = rowOfHz(s, hz); return r < 0 ? -1 : H - (r / s.rows) * H; };
    // frequency guides
    g.font = '10px system-ui, sans-serif';
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    for (const hz of [50, 100, 250, 500, 1000, 2500, 5000, 10000]) {
      const yy = y(hz); if (yy < 0) continue;
      g.beginPath(); g.moveTo(0, yy); g.lineTo(W, yy); g.stroke();
      g.fillText(hz >= 1000 ? `${hz / 1000}k` : String(hz), 3, yy - 2);
    }
    const events = this.eventsInView();
    if (this.showEvents) {
      for (const ev of events) {
        const hz = ev.pitchHz ?? ev.partialsHz[0] ?? ev.timbre.brightnessHz;
        const yy = y(hz) < 0 ? H - 4 : y(hz);
        const x0 = x(ev.startMs), x1 = Math.max(x0 + 2, x(ev.endMs));
        const [r, gg, b] = panColor(0, 0, ev.stereo.pan, true);
        const sel = ev.id === this.selectedEventId;
        g.strokeStyle = ev.status === 'blocked' ? 'rgba(255,70,90,0.95)' : `rgba(${r},${gg},${b},0.9)`;
        g.lineWidth = sel ? 3 : 1.5;
        g.beginPath(); g.moveTo(x0, yy); g.lineTo(x1, yy); g.stroke();
        if (ev.status === 'blocked') {
          g.beginPath(); g.moveTo(x0 - 4, yy - 4); g.lineTo(x0 + 4, yy + 4); g.moveTo(x0 + 4, yy - 4); g.lineTo(x0 - 4, yy + 4); g.stroke();
        } else {
          g.beginPath(); g.arc(x0, yy, sel ? 4 : 2.5, 0, Math.PI * 2); g.stroke();
        }
      }
      g.lineWidth = 1;
    }
    const px = x(nowMs);
    if (px >= 0 && px <= W) {
      g.strokeStyle = 'rgba(255,255,255,0.95)';
      g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    }
    canvas.dataset.cols = String(s.cols);
    canvas.dataset.view = `${Math.round(this.view.lo)}-${Math.round(this.view.hi)}`;
    this.paintPanStrip(events, nowMs, dpr);
  }

  private paintPanStrip(events: SoundEvent[], nowMs: number, dpr: number) {
    const c = this.v.panStrip;
    const W = Math.max(200, Math.round(c.clientWidth || 800)), H = Math.max(24, Math.round(c.clientHeight || 56));
    c.width = W * dpr; c.height = H * dpr;
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#101320';
    g.fillRect(0, 0, W, H);
    const K = Math.max(1, this.keys);
    // lane boundaries: pan -1 at the top (left), +1 at the bottom (right)
    const yPan = (p: number) => ((Math.max(-1, Math.min(1, p)) + 1) / 2) * (H - 4) + 2;
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    for (let k = 1; k < K; k++) { const yy = yPan(-1 + (2 * k) / K); g.beginPath(); g.moveTo(0, yy); g.lineTo(W, yy); g.stroke(); }
    g.strokeStyle = 'rgba(255,255,255,0.3)';
    g.setLineDash([3, 3]); g.beginPath(); g.moveTo(0, yPan(0)); g.lineTo(W, yPan(0)); g.stroke(); g.setLineDash([]);
    const x = (t: number) => ((t - this.view.lo) / Math.max(1, this.view.hi - this.view.lo)) * W;
    for (const ev of events) {
      const yy = yPan(ev.stereo.pan), x0 = x(ev.startMs);
      const sel = ev.id === this.selectedEventId;
      const [r, gg, b] = panColor(0, 0, ev.stereo.pan, true);
      g.fillStyle = ev.status === 'blocked' ? 'rgba(255,70,90,0.95)' : `rgba(${r},${gg},${b},${0.35 + 0.6 * ev.stereo.confidence})`;
      g.fillRect(x0 - (sel ? 2.5 : 1.5), yy - (sel ? 2.5 : 1.5), sel ? 5 : 3, sel ? 5 : 3);
    }
    const px = x(nowMs);
    if (px >= 0 && px <= W) { g.strokeStyle = 'rgba(255,255,255,0.95)'; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke(); }
    c.dataset.events = String(events.length);
  }

  private eventsInView(): SoundEvent[] {
    const tr = this.trace;
    if (!tr) return [];
    const { lo, hi } = this.view;
    return tr.events.filter((e) => e.status !== 'out-of-range' && e.endMs >= lo && e.startMs <= hi);
  }
}

function paintImage(s: Spectrogram, byPan: boolean): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = s.cols; c.height = s.rows;
  const g = c.getContext('2d')!;
  const img = g.createImageData(s.cols, s.rows);
  for (let col = 0; col < s.cols; col++) {
    for (let r = 0; r < s.rows; r++) {
      const i = col * s.rows + r, o = ((s.rows - 1 - r) * s.cols + col) * 4;
      const [R, G, B] = panColor(s.db[i], s.maxDb, s.pan[i], byPan);
      img.data[o] = R; img.data[o + 1] = G; img.data[o + 2] = B; img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}
