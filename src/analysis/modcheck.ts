/**
 * osu!mania Modding Self-Check & Surgical In-Place Fixer (1K..18K).
 *
 * Implements objective, timestamped Beatmap Nominator (BN) / modding-forum checks against the
 * existing chart (and optional audio) so mappers can surgically add, delete, snap, trim, or
 * re-home individual notes WITHOUT regenerating or replacing whole patterns:
 *
 * 1. `ghost-note` (audio): note placed in silence / flat valley with no discernible sound.
 * 2. `missed-accent` (audio): strong prominent musical attack inside a mapped section with no note.
 * 3. `off-snap` (timing): note onset or LN tail drifts 3..18 ms off standard snap ticks (1/1..1/16).
 * 4. `ln-overextend` (audio): LN tail extends >= 120 ms past audio decay into silence.
 * 5. `ln-stagger` (ergonomics): awkward 12..45 ms same-hand LN release stagger before another tap.
 * 6. `micro-ln` (RC): ultra-short LN (< 45 ms) on lower-difficulty charts (< 4.5★ XXY).
 * 7. `stream-jack` (ergonomics): unintended single-lane fast jack (< 115 ms) inside a stream on K >= 4.
 * 8. `chord-loudness` (audio, advisory): heavy 3+ chord placed during a calm low-energy valley.
 *
 * Strictly read-only on inspection; surgical fixes return a cloned Beatmap (undoable in Editor).
 * 100% independent of Strict Vibe Mapping v2 (`src/vibe/*`) and standalone Feel-Scoring.
 */
import { type Beatmap, type Note, cloneBeatmap, getKeys, isLN, makeNote, sortNotes } from '../core/beatmap';
import { redLineAt, snapTime } from '../core/timing';
import { analyze, detectOnsets } from '../automap/analysis';
import { analyzeAudioProfile } from '../automap/audiofeatures';
import { auditSectionContrast } from '../automap/songceiling';
import { starRating } from './difficulty';

export type ModIssueKind =
  | 'ghost-note'
  | 'missed-accent'
  | 'off-snap'
  | 'ln-overextend'
  | 'ln-stagger'
  | 'micro-ln'
  | 'stream-jack'
  | 'chord-loudness'
  | 'section-overmap';

export interface ModIssue {
  id: string;
  kind: ModIssueKind;
  severity: 'error' | 'warn' | 'suggestion';
  timeMs: number;
  column?: number;
  message: string;
  /** Suggested surgical in-place edit (never replaces whole patterns). */
  fix?:
    | { action: 'delete-note'; time: number; column: number }
    | { action: 'add-note'; time: number; column: number }
    | { action: 'snap-note'; time: number; column: number; newTime: number; newEndTime?: number }
    | { action: 'trim-ln'; time: number; column: number; newEndTime: number }
    | { action: 'ln-to-tap'; time: number; column: number }
    | { action: 'move-lane'; time: number; column: number; newColumn: number };
}

export interface ModAuditReport {
  keys: number;
  hasAudio: boolean;
  /** 0..100 beat-sync & modding cleanliness score. */
  modScore: number;
  /** 0..100 audio beat-sync score (100 when no audio issues; null if no audio provided). */
  syncScore: number | null;
  counts: Record<ModIssueKind, number>;
  fixableCount: number;
  issues: ModIssue[];
}

const STANDARD_DIVS = [1, 2, 3, 4, 6, 8, 12, 16];
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function ergoHand(c: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return c < Math.floor(K / 2) ? 0 : 1;
  const half = Math.floor(K / 2);
  if (c < half) return c < Math.floor(half / 2) ? 0 : 1;
  return (c - half) < Math.floor((K - half) / 2) ? 2 : 3;
}

function nearestStandardSnap(map: Beatmap, t: number): { snapped: number; err: number; div: number } | null {
  if (!redLineAt(map, t)) return null;
  let best = t, bestErr = Infinity, bestDiv = 4;
  for (const d of STANDARD_DIVS) {
    const s = Math.round(snapTime(map, t, d));
    const err = Math.abs(s - t);
    if (err < bestErr - 0.5) { bestErr = err; best = s; bestDiv = d; }
  }
  return { snapped: best, err: bestErr, div: bestDiv };
}

/** Pick a single jack-safe, LN-safe, hand-balanced column for inserting or moving a note at `t`. */
function pickSafeColumn(notes: readonly Note[], K: number, t: number, excludeCol = -1, jackMs = 115): number {
  const nHands = K > 10 ? 4 : K === 1 ? 1 : 2;
  const handUse = new Array<number>(nHands).fill(0);
  const blocked = new Set<number>();
  if (excludeCol >= 0) blocked.add(excludeCol);
  for (const n of notes) {
    if (Math.abs(n.time - t) <= 1200) handUse[ergoHand(n.column, K)]++;
    const end = n.endTime ?? n.time;
    if (Math.abs(n.time - t) < jackMs) blocked.add(n.column);
    if (isLN(n) && n.time - 45 <= t && end + 45 >= t) blocked.add(n.column);
  }
  let bestCol = -1, bestCost = Infinity;
  for (let c = 0; c < K; c++) {
    if (blocked.has(c)) continue;
    const h = ergoHand(c, K);
    const cost = handUse[h] * 2 + Math.abs(c - (K - 1) / 2) * 0.2;
    if (cost < bestCost) { bestCost = cost; bestCol = c; }
  }
  if (bestCol >= 0) return bestCol;
  // Fallback: lane furthest in time from `t` (excluding current row collisions)
  const inRow = new Set(notes.filter((n) => Math.abs(n.time - t) <= 5).map((n) => n.column));
  let farCol = -1, farDist = -1;
  for (let c = 0; c < K; c++) {
    if (c === excludeCol || inRow.has(c)) continue;
    let minD = Infinity;
    for (const n of notes) if (n.column === c) minD = Math.min(minD, Math.abs(n.time - t));
    if (minD > farDist) { farDist = minD; farCol = c; }
  }
  return farCol;
}

/**
 * Audit an existing beatmap with osu!mania Ranking Criteria & modding-forum checks.
 * When `audio` is provided, also runs beat-sync checks (ghost notes, missed accents, LN decay, chord loudness).
 */
export function auditChartMod(
  map: Beatmap,
  audio?: { pcm: Float32Array; rate: number } | null,
  opts: { maxIssues?: number } = {},
): ModAuditReport {
  const K = getKeys(map);
  const sorted = sortNotes([...map.notes]);
  const maxIssues = opts.maxIssues ?? 120;
  const counts: Record<ModIssueKind, number> = {
    'ghost-note': 0,
    'missed-accent': 0,
    'off-snap': 0,
    'ln-overextend': 0,
    'ln-stagger': 0,
    'micro-ln': 0,
    'stream-jack': 0,
    'chord-loudness': 0,
    'section-overmap': 0,
  };
  const issues: ModIssue[] = [];
  const push = (it: Omit<ModIssue, 'id'>) => {
    counts[it.kind]++;
    if (issues.length < maxIssues) issues.push({ id: `mod-${issues.length + 1}`, ...it });
  };

  if (!sorted.length) {
    return { keys: K, hasAudio: !!audio, modScore: 100, syncScore: audio ? 100 : null, counts, fixableCount: 0, issues };
  }

  const sr = starRating(map).stars;

  // Group into rows (<= 3 ms)
  const rows: { t: number; notes: Note[] }[] = [];
  for (const n of sorted) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - n.time) <= 3) prev.notes.push(n);
    else rows.push({ t: n.time, notes: [n] });
  }

  // 1. Snapping errors (3..18 ms drift off standard ticks) + micro-LNs (< 45 ms on < 4.5★)
  for (const n of sorted) {
    const sn = nearestStandardSnap(map, n.time);
    const snEnd = isLN(n) ? nearestStandardSnap(map, n.endTime!) : null;
    const headOff = sn && sn.err >= 3 && sn.err <= 18;
    const tailOff = snEnd && snEnd.err >= 3 && snEnd.err <= 18;
    if (headOff || tailOff) {
      const errMs = Math.round(headOff ? sn!.err : snEnd!.err);
      const newTime = headOff ? sn!.snapped : n.time;
      const newEndTime = isLN(n) ? Math.max(newTime + 30, tailOff ? snEnd!.snapped : n.endTime!) : undefined;
      push({
        kind: 'off-snap',
        severity: errMs >= 6 ? 'error' : 'warn',
        timeMs: n.time,
        column: n.column,
        message: `Col ${n.column + 1} ${headOff ? 'head' : 'LN tail'} is ${errMs} ms off 1/${headOff ? sn!.div : snEnd!.div} snap`,
        fix: { action: 'snap-note', time: n.time, column: n.column, newTime, newEndTime },
      });
    }
    if (isLN(n) && sr < 4.5 && n.endTime! - n.time < 45) {
      push({
        kind: 'micro-ln',
        severity: 'warn',
        timeMs: n.time,
        column: n.column,
        message: `Col ${n.column + 1} micro-LN (${Math.round(n.endTime! - n.time)} ms) on ${sr.toFixed(1)}★ chart — convert to tap`,
        fix: { action: 'ln-to-tap', time: n.time, column: n.column },
      });
    }
  }

  // 2. Same-hand LN release staggers (12..45 ms before another tap on the same hand)
  const nHands = K > 10 ? 4 : K === 1 ? 1 : 2;
  if (K >= 2) {
    const handTaps: { time: number; col: number }[][] = Array.from({ length: nHands }, () => []);
    const nextInCol = new Map<Note, number>();
    const lastInCol = new Map<number, Note>();
    for (const n of sorted) {
      const prev = lastInCol.get(n.column);
      if (prev) nextInCol.set(prev, n.time);
      lastInCol.set(n.column, n);
      handTaps[ergoHand(n.column, K)].push({ time: n.time, col: n.column });
    }
    for (const n of sorted) {
      if (!isLN(n)) continue;
      const end = n.endTime!;
      const h = ergoHand(n.column, K);
      const nextT = nextInCol.get(n) ?? Infinity;
      let bestTap = -1, bestDist = Infinity;
      for (const tap of handTaps[h]) {
        if (tap.col === n.column) continue;
        const dist = Math.abs(tap.time - end);
        if (dist < 12) { bestTap = -1; break; }
        if (dist <= 45 && dist < bestDist) { bestDist = dist; bestTap = tap.time; }
      }
      if (bestTap >= 0) {
        const snapEnd = bestTap - n.time >= 90 && bestTap <= nextT - 45 ? bestTap : bestTap - 55 >= n.time + 90 ? bestTap - 55 : -1;
        push({
          kind: 'ln-stagger',
          severity: 'warn',
          timeMs: end,
          column: n.column,
          message: `Col ${n.column + 1} LN tail staggers ${Math.round(bestDist)} ms from same-hand tap`,
          ...(snapEnd > 0 ? { fix: { action: 'trim-ln', time: n.time, column: n.column, newEndTime: snapEnd } } : {}),
        });
      }
    }
  }

  // 3. Unintended stream fast jacks (< 115 ms on single-note rows in K >= 4 where a free lane exists)
  if (K >= 4) {
    const lastColT = new Array<number>(K).fill(-Infinity);
    for (const r of rows) {
      if (r.notes.length === 1) {
        const n = r.notes[0];
        const dt = n.time - lastColT[n.column];
        if (dt > 10 && dt < 115) {
          const alt = pickSafeColumn(sorted, K, n.time, n.column, 120);
          if (alt >= 0) {
            push({
              kind: 'stream-jack',
              severity: 'warn',
              timeMs: n.time,
              column: n.column,
              message: `Col ${n.column + 1} fast single-lane jack (${Math.round(dt)} ms) — move to free col ${alt + 1}`,
              fix: { action: 'move-lane', time: n.time, column: n.column, newColumn: alt },
            });
          }
        }
      }
      for (const n of r.notes) lastColT[n.column] = n.time;
    }
  }

  // 4. Audio-grounded beat-sync checks (ghost notes, missed accents, LN over-extension, chord loudness)
  let syncPenalties = 0;
  if (audio && audio.pcm.length > audio.rate * 0.5) {
    const an = analyze(audio.pcm, audio.rate);
    const frameMs = an.frameDur * 1000;
    const rms = an.rms;
    const flux = an.flux;
    // Compute song active RMS median and quiet noise floor
    const posRms: number[] = [];
    for (let i = 0; i < rms.length; i++) if (rms[i] > 1e-5) posRms.push(rms[i]);
    posRms.sort((a, b) => a - b);
    const medRms = posRms.length ? posRms[Math.floor(posRms.length * 0.5)] : 0.05;
    const silentRms = medRms * 0.14;
    const calmRms = medRms * 0.42;

    const peakInWindow = (arr: Float32Array, tMs: number, halfWinMs: number) => {
      const i0 = Math.max(0, Math.floor((tMs - halfWinMs) / frameMs));
      const i1 = Math.min(arr.length - 1, Math.ceil((tMs + halfWinMs) / frameMs));
      let mx = 0;
      for (let i = i0; i <= i1; i++) if (arr[i] > mx) mx = arr[i];
      return mx;
    };
    const posFlux: number[] = [];
    for (let i = 0; i < flux.length; i++) if (flux[i] > 1e-6) posFlux.push(flux[i]);
    posFlux.sort((a, b) => a - b);
    const medFlux = posFlux.length ? posFlux[Math.floor(posFlux.length * 0.5)] : 0.01;

    // 4a. Ghost notes (note in silence with neither RMS nor spectral flux)
    for (const r of rows) {
      const localRms = peakInWindow(rms, r.t, 35);
      const localFlux = peakInWindow(flux, r.t, 40);
      if (localRms < silentRms && localFlux < medFlux * 0.45) {
        syncPenalties += 2;
        const n = r.notes[0];
        push({
          kind: 'ghost-note',
          severity: 'error',
          timeMs: n.time,
          column: n.column,
          message: `Possible ghost note on col ${n.column + 1}: audio is near-silent here`,
          fix: { action: 'delete-note', time: n.time, column: n.column },
        });
      } else if (K >= 4 && r.notes.length >= 3 && localRms < calmRms) {
        // 4d. Advisory chord-loudness mismatch
        push({
          kind: 'chord-loudness',
          severity: 'suggestion',
          timeMs: r.t,
          message: `${r.notes.length}-note chord in a quiet section — consider thinning for dynamic contrast`,
        });
      }
    }

    // 4b. Missed prominent accents inside the active mapped span
    const firstMapped = rows[0].t;
    const lastMapped = rows[rows.length - 1].t;
    const strongOnsets = detectOnsets(an, 0.25);
    // `o.strength` from detectOnsets is normalized in [0, 1]; flag prominent accents (>= 0.45)
    const strongThresh = clamp(Math.max(0.42, medFlux * 2.2), 0.42, 0.65);
    let lastFlaggedMissed = -Infinity;
    for (const o of strongOnsets) {
      const tMs = Math.round(o.time);
      if (tMs < firstMapped + 250 || tMs > lastMapped - 250) continue;
      if (o.strength < strongThresh) continue;
      if (tMs - lastFlaggedMissed < 450) continue;
      // Only flag inside actively mapped stretches (within 1.5 s of neighboring notes)
      const nearPrev = rows.some((r) => r.t < tMs && tMs - r.t <= 1500);
      const nearNext = rows.some((r) => r.t > tMs && r.t - tMs <= 1500);
      if (!nearPrev || !nearNext) continue;
      const mappedHere = rows.some((r) => Math.abs(r.t - tMs) <= 45);
      if (mappedHere) continue;
      const sn = nearestStandardSnap(map, tMs);
      const targetT = sn && sn.err <= 22 ? sn.snapped : tMs;
      const col = pickSafeColumn(sorted, K, targetT);
      if (col < 0) continue;
      lastFlaggedMissed = tMs;
      syncPenalties += 1.5;
      push({
        kind: 'missed-accent',
        severity: 'warn',
        timeMs: targetT,
        column: col,
        message: `Strong unmapped musical accent here — add single note on col ${col + 1}`,
        fix: { action: 'add-note', time: targetT, column: col },
      });
    }

    // 4c. LN over-extension into silence (>= 120 ms past audio decay)
    for (const n of sorted) {
      if (!isLN(n) || n.endTime! - n.time < 220) continue;
      const endRms = peakInWindow(rms, n.endTime!, 25);
      if (endRms >= silentRms * 1.15) continue;
      // Walk backward from endTime to find where audio actually stayed above silence
      let lastAudible = n.time + 90;
      for (let t = n.endTime!; t >= n.time + 90; t -= 20) {
        if (peakInWindow(rms, t, 15) >= silentRms * 1.25) { lastAudible = t; break; }
      }
      if (n.endTime! - lastAudible >= 120) {
        const sn = nearestStandardSnap(map, lastAudible);
        const trimTo = Math.max(n.time + 90, sn && sn.err <= 35 ? sn.snapped : Math.round(lastAudible));
        if (trimTo < n.endTime! - 60) {
          syncPenalties += 1;
          push({
            kind: 'ln-overextend',
            severity: 'warn',
            timeMs: n.endTime!,
            column: n.column,
            message: `Col ${n.column + 1} LN tail extends ${Math.round(n.endTime! - trimTo)} ms into silence — trim tail`,
            fix: { action: 'trim-ln', time: n.time, column: n.column, newEndTime: trimTo },
          });
        }
      }
    }

    // 4e. Per-section over-stuffing ("anti-Tera") & flat-contrast audit
    if (audio.pcm.length >= audio.rate * 6) {
      const firstRed = map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
      const bpmEst = firstRed ? 60000 / firstRed.beatLength : 140;
      const prof = analyzeAudioProfile(audio.pcm, audio.rate, { bpm: bpmEst, offset: firstRed?.time ?? 0 });
      const secAudit = auditSectionContrast(map, prof, { bpm: bpmEst, keys: K });
      for (const r of secAudit.rows) {
        if (!r.overmapped) continue;
        syncPenalties += r.mood === 'Calm' ? 2.5 : 1.5;
        const reason = r.status === 'flat-contrast'
          ? `Flat contrast in ${r.label} (${r.actualNps.toFixed(1)} NPS rivals Climax) — thin quiet parts`
          : r.status === 'over-chord'
            ? `Chord bloat in ${r.label} (max ${r.actualMaxChord}-note chord vs ≤${r.maxChordSize} cap)`
            : `Overmapped ${r.label} (${r.actualNps.toFixed(1)} NPS vs ≤${r.maxNps.toFixed(1)} natural cap)`;
        push({
          kind: 'section-overmap',
          severity: r.mood === 'Calm' ? 'warn' : 'suggestion',
          timeMs: r.t0,
          message: reason,
        });
      }
    }
  }

  issues.sort((a, b) => a.timeMs - b.timeMs);
  const fixableCount = issues.filter((i) => !!i.fix).length;
  const totalNotes = Math.max(1, sorted.length);
  const structuralPen =
    counts['off-snap'] * 1.2 +
    counts['ln-stagger'] * 1.1 +
    counts['micro-ln'] * 1.0 +
    counts['stream-jack'] * 1.4;
  const normStruct = (structuralPen / Math.max(20, totalNotes * 0.25)) * 35;
  const normSync = audio ? (syncPenalties / Math.max(15, totalNotes * 0.2)) * 45 : 0;
  const syncScore = audio ? +clamp(100 - normSync, 0, 100).toFixed(1) : null;
  const modScore = +clamp(100 - normStruct - normSync * 0.7, 0, 100).toFixed(1);

  return { keys: K, hasAudio: !!audio, modScore, syncScore, counts, fixableCount, issues };
}

/**
 * Apply ONE surgical in-place mod fix to a cloned Beatmap (never regenerates or replaces whole patterns).
 */
export function applySurgicalModFix(map: Beatmap, issue: ModIssue): Beatmap {
  if (!issue.fix) return cloneBeatmap(map);
  const next = cloneBeatmap(map);
  const f = issue.fix;
  const matchIdx = () => next.notes.findIndex((n) => n.column === f.column && Math.abs(n.time - f.time) <= 2);

  if (f.action === 'delete-note') {
    const idx = matchIdx();
    if (idx >= 0) next.notes.splice(idx, 1);
  } else if (f.action === 'add-note') {
    const dup = next.notes.some((n) => n.column === f.column && Math.abs(n.time - f.time) <= 8);
    if (!dup) next.notes.push(makeNote(f.time, f.column));
  } else if (f.action === 'snap-note') {
    const idx = matchIdx();
    if (idx >= 0) {
      next.notes[idx].time = f.newTime;
      if (f.newEndTime !== undefined) next.notes[idx].endTime = f.newEndTime;
    }
  } else if (f.action === 'trim-ln') {
    const idx = matchIdx();
    if (idx >= 0 && next.notes[idx].endTime !== undefined) {
      next.notes[idx].endTime = Math.max(next.notes[idx].time + 50, f.newEndTime);
    }
  } else if (f.action === 'ln-to-tap') {
    const idx = matchIdx();
    if (idx >= 0) delete next.notes[idx].endTime;
  } else if (f.action === 'move-lane') {
    const idx = matchIdx();
    if (idx >= 0) {
      const busy = next.notes.some((n, i) => i !== idx && n.column === f.newColumn && Math.abs(n.time - f.time) <= 10);
      if (!busy) next.notes[idx].column = f.newColumn;
    }
  }
  next.notes = sortNotes(next.notes);
  return next;
}

/**
 * Apply all safe surgical fixes (off-snap, ghost-note, ln-overextend, ln-stagger, micro-ln, stream-jack)
 * in one batch without touching surrounding patterns.
 */
export function applySafeModFixes(
  map: Beatmap,
  issues: readonly ModIssue[],
  opts: { includeAddNotes?: boolean } = {},
): { map: Beatmap; applied: number } {
  let cur = cloneBeatmap(map);
  let applied = 0;
  for (const it of issues) {
    if (!it.fix) continue;
    if (it.fix.action === 'add-note' && !opts.includeAddNotes) continue;
    const beforeLen = cur.notes.length;
    const beforeSnap = JSON.stringify(cur.notes);
    const next = applySurgicalModFix(cur, it);
    if (next.notes.length !== beforeLen || JSON.stringify(next.notes) !== beforeSnap) {
      cur = next;
      applied++;
    }
  }
  return { map: cur, applied };
}
