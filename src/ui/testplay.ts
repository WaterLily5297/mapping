/**
 * Test play in the Editor, like osu!'s: the chart plays from the cursor, the live-mapping keys
 * hit the notes and every press is judged as it happens (src/tools/judge.ts LiveJudge). Hit notes
 * disappear, missed ones fade, a held LN's head stays on the line; the judgement, combo,
 * accuracy and recent hit errors are drawn over the field. Editing is off while it runs. Esc
 * stops it, puts the cursor back where it started and hands the summary to `onRun`.
 *
 * The offset (ms) moves the play clock (what is drawn and what is judged) earlier by that much,
 * for audio output that is heard late; it is kept in this browser.
 */
import type { Editor, PlayLook, PlayOverlay } from './editor';
import { columnColor } from './editor';
import type { AudioPlayer } from './audio';
import { LiveJudge, accuracyOf, windows, type Judgement, type JudgeSummary, type KeyEvent, type NoteResult } from '../tools/judge';
import type { Note } from '../core/beatmap';
import { SIGNAL, COOL, rgba } from './palette';

export interface TestPlayDeps {
  editor: Editor;
  audio: AudioPlayer;
  status(msg: string): void;
  fmtTime(ms: number): string;
  /** OD for the judgement windows */
  od(): number;
  /** a finished run: judged notes from t0 to t1 */
  onRun(summary: JudgeSummary, t0: number, t1: number): void;
  /** called when a run starts or stops, to update buttons */
  onState(running: boolean): void;
}

const OFFSET_KEY = 'maniamap.playtest.offset';
const SHOW_MS = 450; // how long a judgement stays on screen
const ERRORS_SHOWN = 40;
const COLORS: Record<Judgement, string> = { MAX: SIGNAL, '300': '#ffe9a0', '200': COOL, '100': '#7fa8ff', '50': '#b49cff', miss: '#ff5a6e' };

const storage = (() => { try { return window.localStorage; } catch { return null; } })();

export function loadOffset(): number {
  const v = Number(storage?.getItem(OFFSET_KEY) ?? 0);
  return Number.isFinite(v) ? v : 0;
}
export function saveOffset(ms: number): void {
  if (Number.isFinite(ms)) storage?.setItem(OFFSET_KEY, String(ms));
}

interface Run {
  t0: number;
  offset: number;
  judge: LiveJudge;
  /** the 50 window: an LN let go earlier than this before its end is shown faded */
  early: number;
  down: Set<number>;
  done: NoteResult[];
  last: { judgement: Judgement; at: number } | null;
  combo: number;
  errors: { error: number; at: number }[];
  missWindow: number;
}

export function initTestPlay(d: TestPlayDeps) {
  const ed = d.editor;
  let run: Run | null = null;

  const clock = () => d.audio.now() - (run?.offset ?? 0);

  const take = (r: Run, results: NoteResult[], at: number) => {
    for (const x of results) {
      r.done.push(x);
      r.last = { judgement: x.judgement, at };
      if (x.judgement === 'miss') r.combo = 0;
      else {
        r.combo++;
        r.errors.push({ error: x.error!, at });
        if (r.errors.length > ERRORS_SHOWN) r.errors.shift();
      }
    }
  };

  const look = (n: Note): PlayLook | undefined => {
    if (!run) return undefined;
    const res = run.judge.resultOf(n);
    if (!res) return undefined;
    if (res.judgement === 'miss') return 'dim';
    if (n.endTime === undefined) return 'hidden';
    if (run.judge.heldIn(n.column) === n) return clock() < n.endTime ? 'held' : 'hidden';
    return res.releaseError !== undefined && res.releaseError !== null && res.releaseError < -run.early ? 'dim' : 'hidden';
  };

  const draw: PlayOverlay['draw'] = (ctx, f) => {
    if (!run) return;
    // notes nobody pressed become misses as time passes; the editor draws once per frame
    take(run, run.judge.advance(f.now), f.now);
    const fieldW = f.colW * f.keys, cx = f.x + fieldW / 2;
    ctx.save();
    // key lights
    for (const lane of run.down) {
      const x = f.x + lane * f.colW, color = columnColor(lane, f.keys);
      const g = ctx.createLinearGradient(0, f.judgeY - 140, 0, f.judgeY);
      g.addColorStop(0, rgba(color, 0));
      g.addColorStop(1, rgba(color, 0.28));
      ctx.fillStyle = g;
      ctx.fillRect(x, f.judgeY - 140, f.colW, 140);
      ctx.fillStyle = rgba(color, 0.55);
      ctx.fillRect(x + 3, f.judgeY + 8, f.colW - 6, 26);
    }
    // judgement and combo
    ctx.textAlign = 'center';
    if (run.last && f.now - run.last.at < SHOW_MS) {
      ctx.globalAlpha = 1 - Math.max(0, f.now - run.last.at - SHOW_MS / 2) / (SHOW_MS / 2);
      ctx.fillStyle = COLORS[run.last.judgement];
      ctx.font = '700 28px Inter, system-ui, sans-serif';
      ctx.fillText(run.last.judgement === 'miss' ? 'MISS' : run.last.judgement, cx, f.judgeY * 0.5);
      ctx.globalAlpha = 1;
    }
    if (run.combo > 0) {
      ctx.fillStyle = '#e6e9f0';
      ctx.font = '600 20px Inter, system-ui, sans-serif';
      ctx.fillText(String(run.combo), cx, f.judgeY * 0.5 + 30);
    }
    // accuracy
    ctx.textAlign = 'right';
    ctx.fillStyle = '#c9d1e0';
    ctx.font = '600 14px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(`${(accuracyOf(run.done) * 100).toFixed(2)}%`, f.x + fieldW - 6, 22);
    // hit errors: early left, late right, over the miss window
    const barW = Math.min(fieldW - 8, 220), barY = f.judgeY + 52, half = barW / 2;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(cx - half, barY, barW, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillRect(cx - 0.5, barY - 6, 1, 14);
    for (const e of run.errors) {
      ctx.globalAlpha = Math.max(0.15, 1 - (f.now - e.at) / 4000);
      ctx.fillStyle = e.error < 0 ? '#6ea0ff' : '#ff6e78';
      ctx.fillRect(cx + Math.max(-1, Math.min(1, e.error / run.missWindow)) * half - 1, barY - 5, 2, 12);
    }
    ctx.restore();
  };

  const overlay: PlayOverlay = { now: clock, look, draw };

  const onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (!run) {
      if (e.type === 'keydown' && ed.active && (e.ctrlKey || e.metaKey) && e.key === 'Enter' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        void start();
      }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); if (e.type === 'keydown') stop(); return; }
    const lane = ed.layout.indexOf(e.key.toLowerCase());
    if (lane < 0 || lane >= ed.keys) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const down = e.type === 'keydown';
    if (down && run.down.has(lane)) return; // key repeat
    if (down) run.down.add(lane); else run.down.delete(lane);
    const ev: KeyEvent = { time: clock(), lane, down };
    take(run, run.judge.feed(ev), ev.time);
    if (down && ed.hitTicks) d.audio.tick();
  };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);

  async function start(): Promise<void> {
    if (run) return;
    if (!d.audio.loaded) { d.status('Open the song\'s audio first.'); return; }
    ed.live = false;
    const t0 = d.audio.now(), w = windows(d.od());
    run = {
      t0, offset: loadOffset(),
      judge: new LiveJudge(ed.map.notes.filter((n) => n.time >= t0 + 50), d.od()),
      early: w['50'], missWindow: w.miss,
      down: new Set(), done: [], last: null, combo: 0, errors: [],
    };
    ed.play = overlay;
    d.onState(true);
    d.status(`Test play from ${d.fmtTime(t0)}: keys ${ed.layout.toUpperCase()}. Esc stops.`);
    if (d.audio.playing) return;
    try {
      await d.audio.toggle();
    } catch (err) {
      // the browser refused to play (e.g. no user gesture yet): undo the start and say why
      run = null;
      ed.play = null;
      d.onState(false);
      d.status(`Could not start the audio: ${(err as Error).message}`);
    }
  }

  function stop(): void {
    if (!run) return;
    const r = run, t1 = clock();
    d.audio.pause();
    run = null;
    ed.play = null;
    ed.seek(r.t0);
    d.onState(false);
    d.onRun(r.judge.finish(t1), r.t0, t1);
  }

  d.audio.el.addEventListener('ended', () => stop());

  return { start, stop, get running() { return run !== null; } };
}
