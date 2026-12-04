import { type Beatmap, type Note, cloneBeatmap, getKeys, isLN, makeNote, sortNotes } from '../core/beatmap';
import { redLineAt, snapTime } from '../core/timing';
import { fixOverlaps, breakFastJacks, fullLN, inverseLN } from '../tools/transforms';
import { dirt } from '../tools/cleanliness';
import { analyzeKinematics } from '../analysis/kinematics';
import { limits } from '../automap/sounddriven';
import { alignLnReleases } from '../automap/phrasemotif';
import type { SectionConstraints, SectionPatternId, SectionSpec } from './sections';

export interface SeamFixReport {
  lnsTrimmed: number;
  overlapsRemoved: number;
  seamJacksMoved: number;
  /** note heads / LN tails within one beat of a seam pulled back onto the beat grid (a few ms off) */
  notesSnapped?: number;
}

const cap = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(x)));

const GRID_DIVISORS = [1, 2, 3, 4, 6, 8, 12, 16];

/**
 * The nearest beat-grid time (1/1 … 1/16, including triplets) when `t` is within `maxDevMs` of it;
 * otherwise `t` unchanged (a deliberately unsnapped note stays where it is).
 */
export function snapNearGrid(map: Beatmap, t: number, maxDevMs = 6): number {
  let best = t, bestD = Infinity;
  for (const d of GRID_DIVISORS) {
    const s = snapTime(map, t, d);
    const dd = Math.abs(s - t);
    if (dd < bestD) { bestD = dd; best = s; }
  }
  return bestD <= maxDevMs ? Math.round(best) : t;
}

export interface SectionConstraintReport {
  notesAddedForMinNps: number;
  notesTrimmedForMaxNps: number;
  chordNotesTrimmed: number;
  chordNotesAdded: number;
  lnsAdjusted: number;
  jacksMoved: number;
}

// ------------------------------------------------------------------ 4. Strict Per-Section Constraints Enforcer (1K–18K)

function ergoHand(col: number, K: number): number {
  if (K <= 1) return 0;
  if (K <= 10) return col < Math.floor(K / 2) ? 0 : 1;
  const half = Math.floor(K / 2);
  if (col < half) return col < Math.floor(half / 2) ? 0 : 1;
  return (col - half) < Math.floor((K - half) / 2) ? 2 : 3;
}

/**
 * Enforce strict user constraints (`minNps`, `maxNps`, `minChord`, `maxChord`, `allowJacks`, `lnRatio`)
 * ONLY inside `[section.t0, section.t1)`, keeping notes outside untouched and preserving snap grid & playability.
 */
export function enforceSectionConstraints(
  source: Beatmap,
  section: { t0: number; t1: number; isBreak?: boolean; stars?: number; pattern?: SectionPatternId },
  constraints: SectionConstraints | undefined,
  opts: {
    /**
     * Musical accent strength 0..1 over time (accent.ts: Audio Intelligence and/or extracted
     * sounds). When given, thinning keeps the rows on the strongest sounds and filling puts new
     * notes on them instead of on the first free grid ticks.
     */
    accent?: (t: number) => number;
  } = {},
): { map: Beatmap; report: SectionConstraintReport } {
  const rep: SectionConstraintReport = {
    notesAddedForMinNps: 0,
    notesTrimmedForMaxNps: 0,
    chordNotesTrimmed: 0,
    chordNotesAdded: 0,
    lnsAdjusted: 0,
    jacksMoved: 0,
  };
  const next = cloneBeatmap(source);
  const K = getKeys(next);
  const { t0, t1 } = section;
  const outside = next.notes.filter((n) => n.time < t0 || n.time >= t1);
  let inside = sortNotes(next.notes.filter((n) => n.time >= t0 && n.time < t1));

  // Break section: cleanly clear notes inside [t0, t1)
  if (section.isBreak || section.pattern === 'break' || (constraints?.maxNps !== undefined && constraints.maxNps <= 0)) {
    rep.notesTrimmedForMaxNps = inside.length;
    next.notes = sortNotes(outside);
    return { map: next, report: rep };
  }
  if (!constraints) return { map: next, report: rep };
  // contradictory bounds: the Max side wins (resolve.ts reports this to the user)
  constraints = { ...constraints };
  if (constraints.minNps !== undefined && constraints.maxNps !== undefined && constraints.minNps > constraints.maxNps) constraints.minNps = constraints.maxNps;
  if (constraints.minChord !== undefined && constraints.maxChord !== undefined && constraints.minChord > constraints.maxChord) constraints.minChord = constraints.maxChord;
  const accent = opts.accent ?? (() => 0);
  const hasAccent = !!opts.accent;

  const durSec = Math.max(0.5, (t1 - t0) / 1000);
  const red0 = redLineAt(next, t0) ?? next.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
  const beatMs = red0?.beatLength ?? 500;
  const jackMs = limits(section.stars ?? 4, K).jackMs;
  const handCount = K > 10 ? 4 : K === 1 ? 1 : 2;
  const handLoad = new Array<number>(handCount).fill(0);
  for (const n of inside) handLoad[ergoHand(n.column, K)]++;

  const groupRows = (ns: Note[]) => {
    const out: { t: number; notes: Note[] }[] = [];
    for (const n of sortNotes(ns)) {
      const r = out[out.length - 1];
      if (r && Math.abs(n.time - r.t) <= 3) r.notes.push(n);
      else out.push({ t: n.time, notes: [n] });
    }
    return out;
  };

  const colFree = (ns: readonly Note[], col: number, t: number, end = t, gap = jackMs) =>
    !ns.some((n) => n.column === col && (n.endTime ?? n.time) >= t - gap && n.time <= end + gap);

  const pickBestCol = (ns: readonly Note[], t: number, usedCols: Set<number>, gap = jackMs): number => {
    const minL = Math.min(...handLoad);
    let best = -1, bestScore = -Infinity;
    for (let c = 0; c < K; c++) {
      if (usedCols.has(c)) continue;
      if (!colFree(ns, c, t, t, gap)) continue;
      const h = ergoHand(c, K);
      const sc = -(handLoad[h] - minL) * 0.4 - Math.abs(c - (K - 1) / 2) * 0.05;
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    return best;
  };

  // 1. Hard Max Chord Cap (jack-aware, hand-balanced & column-spread)
  if (constraints.maxChord !== undefined && constraints.maxChord >= 1 && constraints.maxChord < K) {
    const capC = cap(constraints.maxChord, 1, K);
    const rows = groupRows(inside);
    const colLoad = new Array<number>(K).fill(0);
    const rebuilt: Note[] = [];
    let prevChosenCols = new Set<number>();
    let prevChosenT = -Infinity;
    rows.forEach((r, ri) => {
      if (r.notes.length <= capC) {
        rebuilt.push(...r.notes);
        prevChosenCols = new Set(r.notes.map((n) => n.column));
        prevChosenT = r.t;
        for (const n of r.notes) colLoad[n.column]++;
        return;
      }
      const prevCols = r.t - prevChosenT <= 240 ? prevChosenCols : new Set<number>();
      const nextRow = ri + 1 < rows.length && rows[ri + 1].t - r.t <= 220 ? rows[ri + 1] : null;
      const nextCols = new Set(nextRow && nextRow.notes.length <= capC ? nextRow.notes.map((n) => n.column) : []);
      const pool = [...r.notes];
      const chosen: Note[] = [];
      const usedHands = new Set<number>();
      while (chosen.length < capC && pool.length) {
        let bi = 0, bs = -Infinity;
        const minCL = Math.min(...colLoad);
        for (let i = 0; i < pool.length; i++) {
          const n = pool[i], h = ergoHand(n.column, K);
          let sc = (isLN(n) ? 5 : 0) + (usedHands.has(h) ? 0 : 1.5);
          if (prevCols.has(n.column)) sc -= 4.0;
          if (nextCols.has(n.column)) sc -= 2.5;
          sc -= (colLoad[n.column] - minCL) * 0.35;
          if (sc > bs) { bs = sc; bi = i; }
        }
        const p = pool.splice(bi, 1)[0];
        chosen.push(p);
        usedHands.add(ergoHand(p.column, K));
        colLoad[p.column]++;
      }
      rep.chordNotesTrimmed += r.notes.length - chosen.length;
      rebuilt.push(...chosen);
      prevChosenCols = new Set(chosen.map((n) => n.column));
      prevChosenT = r.t;
    });
    inside = sortNotes(rebuilt);
  }

  // 2. Minimum Chord Size on Strong Downbeat Accents
  if (constraints.minChord !== undefined && constraints.minChord >= 2 && K >= 2) {
    const minC = cap(constraints.minChord, 2, constraints.maxChord ? Math.min(K, constraints.maxChord) : K);
    const rows = groupRows(inside);
    for (const r of rows) {
      const red = redLineAt(next, r.t) ?? red0;
      const bLen = red?.beatLength ?? beatMs;
      const ph = red ? (((r.t - red.time) % bLen) + bLen) % bLen : 0;
      const onBeat = Math.min(ph, bLen - ph) <= Math.max(18, bLen * 0.08);
      if (!onBeat || r.notes.length >= minC) continue;
      const used = new Set(r.notes.map((n) => n.column));
      while (r.notes.length < minC) {
        const col = pickBestCol(inside, r.t, used, constraints.allowJacks ? 35 : jackMs);
        if (col < 0) break;
        const added = makeNote(r.t, col);
        r.notes.push(added);
        inside.push(added);
        used.add(col);
        handLoad[ergoHand(col, K)]++;
        rep.chordNotesAdded++;
      }
    }
    inside = sortNotes(inside);
  }

  // 3. Hard Max NPS Cap: drop the weakest rows (off the beat, on no sound), never two neighbours
  //    in a row while others remain, and thin chords to one note per hand before whole rows go
  if (constraints.maxNps !== undefined && constraints.maxNps > 0) {
    const maxNotes = Math.max(1, Math.round(constraints.maxNps * durSec));
    if (inside.length > maxNotes) {
      const rows = groupRows(inside);
      const scored = rows.map((r, idx) => {
        const red = redLineAt(next, r.t) ?? red0;
        const bLen = red?.beatLength ?? beatMs;
        const ph = red ? (((r.t - red.time) % bLen) + bLen) % bLen : 0;
        const onBeat = Math.min(ph, bLen - ph) <= 18;
        const onHalf = Math.abs(ph - bLen * 0.5) <= 18;
        const hasLn = r.notes.some((n) => isLN(n));
        return { r, idx, score: (onBeat ? 3 : onHalf ? 1.8 : 0.4) + (hasLn ? 2.0 : 0) + (hasAccent ? 3.0 * accent(r.t) : 0) };
      });
      let curCount = inside.length;
      const dropRow = new Set<number>();
      const order = [...scored].sort((a, b) => a.score - b.score || a.idx - b.idx);
      // first: thin chords on the weakest rows, keeping one note per hand (LNs first)
      for (const item of order) {
        if (curCount <= maxNotes) break;
        if (item.r.notes.length <= 1) continue;
        const byHand = new Map<number, Note>();
        for (const n of [...item.r.notes].sort((a, b) => Number(isLN(b)) - Number(isLN(a)))) {
          const h = ergoHand(n.column, K);
          if (!byHand.has(h)) byHand.set(h, n);
        }
        const keepN = Math.max(1, Math.min(byHand.size, item.r.notes.length - (curCount - maxNotes)));
        const keep = [...byHand.values()].slice(0, keepN);
        const canDrop = item.r.notes.length - keep.length;
        if (canDrop <= 0) continue;
        item.r.notes = keep;
        curCount -= canDrop;
        rep.notesTrimmedForMaxNps += canDrop;
      }
      // then whole rows, weakest first, skipping neighbours of dropped rows on the first pass
      for (const pass of [0, 1]) {
        for (const item of order) {
          if (curCount <= maxNotes) break;
          if (dropRow.has(item.idx)) continue;
          if (pass === 0 && (dropRow.has(item.idx - 1) || dropRow.has(item.idx + 1))) continue;
          dropRow.add(item.idx);
          curCount -= item.r.notes.length;
          rep.notesTrimmedForMaxNps += item.r.notes.length;
        }
      }
      inside = sortNotes(rows.filter((_, i) => !dropRow.has(i)).flatMap((r) => r.notes));
    }
  }

  // 4. Guaranteed Minimum NPS Floor: new snapped, jack-safe, hand-balanced notes on the empty grid
  //    ticks with the strongest sounds (coarsest grid first), then clean jumps
  if (constraints.minNps !== undefined && constraints.minNps > 0) {
    const minNotes = Math.round(constraints.minNps * durSec);
    if (inside.length < minNotes) {
      const gap = constraints.allowJacks ? 45 : jackMs;
      const existingTimes = new Set(inside.map((n) => Math.round(n.time / 8)));
      const divs = [1, 2, 4, 8];
      for (const div of divs) {
        if (inside.length >= minNotes) break;
        const step = beatMs / div;
        if (step < Math.max(55, gap * 0.55)) continue;
        const startGrid = red0 ? red0.time + Math.ceil((t0 - red0.time) / step) * step : t0;
        const ticks: { t: number; w: number }[] = [];
        for (let t = startGrid; t < t1 - 20; t += step) {
          const snapped = Math.round(red0 ? snapTime(next, t, div) : t);
          if (snapped < t0 || snapped >= t1) continue;
          if (existingTimes.has(Math.round(snapped / 8))) continue;
          ticks.push({ t: snapped, w: hasAccent ? accent(snapped) : 0 });
        }
        // strongest sounds first; ties keep time order so the fill stays spread out
        if (hasAccent) ticks.sort((a, b) => b.w - a.w || a.t - b.t);
        for (const tk of ticks) {
          if (inside.length >= minNotes) break;
          if (existingTimes.has(Math.round(tk.t / 8))) continue;
          const col = pickBestCol(inside, tk.t, new Set(), gap);
          if (col < 0) continue;
          inside.push(makeNote(tk.t, col));
          existingTimes.add(Math.round(tk.t / 8));
          handLoad[ergoHand(col, K)]++;
          rep.notesAddedForMinNps++;
        }
      }
      // If grid slots are full and maxChord allows, cleanly upgrade single beat rows into 2-note jumps
      const maxC = cap(constraints.maxChord ?? Math.min(K, K <= 4 ? 2 : 3), 1, K);
      if (inside.length < minNotes && maxC >= 2) {
        const rows = groupRows(inside);
        if (hasAccent) rows.sort((a, b) => accent(b.t) - accent(a.t) || a.t - b.t);
        for (const r of rows) {
          if (inside.length >= minNotes) break;
          if (r.notes.length >= maxC) continue;
          const used = new Set(r.notes.map((n) => n.column));
          const col = pickBestCol(inside, r.t, used, gap);
          if (col < 0) continue;
          inside.push(makeNote(r.t, col));
          handLoad[ergoHand(col, K)]++;
          rep.notesAddedForMinNps++;
        }
      }
      inside = sortNotes(inside);
    }
  }

  // 5. Disallow unintentional fast jacks when explicitly requested
  if (constraints.allowJacks === false && K >= 4 && inside.length >= 4) {
    const tmp = cloneBeatmap(next);
    tmp.notes = inside;
    const bf = breakFastJacks(tmp, { maxRowSize: 2 });
    inside = sortNotes(bf.map.notes);
    rep.jacksMoved = bf.moved;
  }

  // 6. Apply Full LN / Inverse LN transforms if the user explicitly chose those presets and AI returned mostly rice
  if (section.pattern === 'ln-inverse' && inside.length >= 4) {
    const curLn = inside.filter((n) => isLN(n)).length / inside.length;
    if (curLn < 0.55) {
      const tmp = cloneBeatmap(next);
      tmp.notes = inside;
      const inv = inverseLN(tmp, { gapBeats: 0.125 });
      inside = sortNotes(inv.notes);
      rep.lnsAdjusted = inside.filter((n) => isLN(n)).length;
    }
  } else if (section.pattern === 'ln-full' && inside.length >= 4) {
    const curLn = inside.filter((n) => isLN(n)).length / inside.length;
    if (curLn < 0.55) {
      const tmp = cloneBeatmap(next);
      tmp.notes = inside;
      const fl = fullLN(tmp, { gapBeats: 0.25 });
      inside = sortNotes(fl.notes);
      rep.lnsAdjusted = inside.filter((n) => isLN(n)).length;
    }
  }

  // Trim any LN extending past t1 - releaseGap
  const relGap = Math.max(40, Math.round(beatMs / 8));
  for (const n of inside) {
    if (n.endTime !== undefined && n.endTime > t1 - relGap) {
      const trimmed = Math.round(t1 - relGap);
      if (trimmed - n.time >= 60) n.endTime = trimmed;
      else delete n.endTime;
    }
  }

  next.notes = sortNotes([...outside, ...inside]);
  return { map: fixOverlaps(next), report: rep };
}

// ------------------------------------------------------------------ 5. Clean Seam Stitcher (1K–18K)

/**
 * Stitch independently generated sections cleanly into a single Beatmap (or surgically replace
 * ONE regenerated section inside `baseMap` while preserving every other section verbatim).
 *
 * Guarantees at every boundary:
 *   1. No LN tail crosses into the next section's notes (trimmed cleanly with safe release gap).
 *   2. Zero overlapping notes at any seam.
 *   3. Zero unintentional cross-seam fast jacks (`< minJackGap`) across `[tBoundary - 350ms, tBoundary + 350ms]`
 *      unless the entering section explicitly allows jacks.
 *   4. All timestamps stay cleanly snapped to the shared timing grid.
 *
 * With preserveNotes, use exact section ranges, keep onsets and columns, and only repair overlaps
 * and releases at the seams.
 */
export function stitchSections(
  baseMap: Beatmap,
  sectionSlices: ReadonlyMap<string, Beatmap>,
  sections: readonly SectionSpec[],
  opts: { keepBaseOutsideSections?: boolean; preserveNotes?: boolean } = {},
): { map: Beatmap; seamFixes: SeamFixReport } {
  const out = cloneBeatmap(baseMap);
  const K = getKeys(out);
  const ordered = [...sections].sort((a, b) => a.t0 - b.t0);
  const seamFixes: SeamFixReport = { lnsTrimmed: 0, overlapsRemoved: 0, seamJacksMoved: 0, notesSnapped: 0 };

  const collected: { sec: SectionSpec; notes: Note[] }[] = [];

  for (const sec of ordered) {
    const red = redLineAt(out, sec.t0) ?? out.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const beatMs = red?.beatLength ?? 500;
    const maxEnd = opts.preserveNotes ? Math.ceil(sec.t1) - 1 : sec.t1 - Math.max(40, Math.round(beatMs / 8));
    const slice = sectionSlices.get(sec.id);
    let notes: Note[];

    if (sec.isBreak || sec.pattern === 'break') {
      notes = [];
    } else if (slice) {
      const edgeOffset = opts.preserveNotes ? 0 : 2;
      notes = slice.notes
        .filter((n) => n.time >= sec.t0 - edgeOffset && n.time < sec.t1 - edgeOffset)
        .map((n) => ({ ...n, column: Math.max(0, Math.min(K - 1, n.column)) }));
    } else {
      // Keep existing notes from baseMap inside this untouched section
      notes = baseMap.notes
        .filter((n) => n.time >= sec.t0 && n.time < sec.t1)
        .map((n) => ({ ...n }));
    }

    // Leave unselected slices alone in select mode.
    if (!opts.preserveNotes || slice) {
      for (const n of notes) {
        if (n.endTime === undefined || n.endTime <= maxEnd) continue;
        const trimmed = Math.round(maxEnd);
        if (trimmed - n.time >= (opts.preserveNotes ? 1 : 60)) n.endTime = trimmed;
        else delete n.endTime;
        seamFixes.lnsTrimmed++;
      }
    }
    collected.push({ sec, notes: sortNotes(notes) });
  }

  // Seam grid: sections generated apart can land a few ms off the shared grid right at their edges
  for (let i = 0; !opts.preserveNotes && i < collected.length; i++) {
    const { sec, notes } = collected[i];
    if (!notes.length) continue;
    const beat = (redLineAt(out, sec.t0) ?? out.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0))?.beatLength ?? 500;
    for (const n of notes) {
      const nearSeam = n.time - sec.t0 <= beat || sec.t1 - n.time <= beat;
      if (!nearSeam) continue;
      const st = snapNearGrid(out, n.time);
      if (st !== n.time && st >= sec.t0 && st < sec.t1) { n.time = st; seamFixes.notesSnapped!++; }
      if (n.endTime !== undefined) {
        const se = snapNearGrid(out, n.endTime);
        if (se !== n.endTime && se - n.time >= 60) { n.endTime = se; seamFixes.notesSnapped!++; }
      }
    }
  }

  // Seam hygiene: resolve cross-seam fast jacks on entering section without shifting any note timestamp
  for (let i = 1; !opts.preserveNotes && i < collected.length; i++) {
    const prev = collected[i - 1];
    const cur = collected[i];
    if (!prev.notes.length || !cur.notes.length) continue;
    if (cur.sec.constraints?.allowJacks || cur.sec.pattern === 'chordjack' || K <= 1) continue;

    const seamT = cur.sec.t0;
    const jackMs = limits(cur.sec.stars || 4, K).jackMs;
    const prevTail = prev.notes.filter((n) => (n.endTime ?? n.time) >= seamT - jackMs - 40);
    if (!prevTail.length) continue;

    const prevColEnd = new Map<number, number>();
    for (const n of prevTail) {
      const endT = n.endTime ?? n.time;
      prevColEnd.set(n.column, Math.max(prevColEnd.get(n.column) ?? -Infinity, endT));
    }

    const enterHead = cur.notes.filter((n) => n.time <= seamT + jackMs + 40);
    const enterRows: Note[][] = [];
    for (const n of enterHead) {
      const r = enterRows[enterRows.length - 1];
      if (r && Math.abs(n.time - r[0].time) <= 3) r.push(n);
      else enterRows.push([n]);
    }

    for (const row of enterRows) {
      const rowT = row[0].time;
      const usedCols = new Set(row.map((n) => n.column));
      for (const n of row) {
        const lastEnd = prevColEnd.get(n.column) ?? -Infinity;
        if (rowT - lastEnd >= jackMs) continue;
        // Find nearest free column that doesn't jack with prevTail or cur's next 180ms notes
        let bestCol = -1;
        let bestDist = Infinity;
        for (let c = 0; c < K; c++) {
          if (usedCols.has(c)) continue;
          if (rowT - (prevColEnd.get(c) ?? -Infinity) < jackMs) continue;
          const clash = cur.notes.some(
            (m) => m !== n && m.column === c && (m.endTime ?? m.time) >= rowT - jackMs && m.time <= (n.endTime ?? rowT) + jackMs,
          );
          if (clash) continue;
          const dist = Math.abs(c - n.column);
          if (dist < bestDist) { bestDist = dist; bestCol = c; }
        }
        if (bestCol >= 0) {
          usedCols.delete(n.column);
          n.column = bestCol;
          usedCols.add(bestCol);
          seamFixes.seamJacksMoved++;
        }
      }
    }
  }

  // Preserve notes outside all defined sections if requested (e.g., manual range regeneration)
  const extraOutside: Note[] = [];
  if (opts.keepBaseOutsideSections !== false) {
    for (const n of baseMap.notes) {
      if (!ordered.some((s) => n.time >= s.t0 && n.time < s.t1)) extraOutside.push({ ...n });
    }
  }

  const allNotes = sortNotes([...extraOutside, ...collected.flatMap((c) => c.notes)]);
  const beforeFix = allNotes.length;
  out.notes = allNotes;
  const fixed = fixOverlaps(out);
  seamFixes.overlapsRemoved = Math.max(0, beforeFix - fixed.notes.length);
  if (K >= 2) alignLnReleases(fixed.notes, K);
  fixed.notes = sortNotes(fixed.notes);
  return { map: fixed, seamFixes };
}

export interface ContinuityReport {
  sectionsLinked: number;
  notesRehomed: number;
}

/**
 * Cross-section structural continuity for recurring musical clusters (e.g. Chorus B1 -> Chorus B2):
 * For the opening 2 bars of a repeat section sharing `clusterId` with an earlier section, transfers
 * the earlier section's opening lane motif (mirrored on even occurrences so hands stay balanced) onto
 * rows with identical timestamps relative to the section start and matching chord size, keeping every
 * timestamp and LN duration intact and reverting automatically if jacks, balance, or kinematics regress.
 */
export function harmonizeRecurringSections(
  map: Beatmap,
  sections: readonly SectionSpec[],
): { map: Beatmap; report: ContinuityReport } {
  const K = getKeys(map);
  if (K < 2 || sections.length < 2) return { map, report: { sectionsLinked: 0, notesRehomed: 0 } };
  const ordered = [...sections].filter((s) => !s.isBreak && s.clusterId !== undefined).sort((a, b) => a.t0 - b.t0);
  if (ordered.length < 2) return { map, report: { sectionsLinked: 0, notesRehomed: 0 } };

  const anchorByCluster = new Map<number, SectionSpec>();
  let cur = cloneBeatmap(map);
  const report: ContinuityReport = { sectionsLinked: 0, notesRehomed: 0 };

  const groupRows = (notes: Note[]) => {
    const rows: Note[][] = [];
    for (const n of sortNotes(notes)) {
      const last = rows[rows.length - 1];
      if (last && Math.abs(last[0].time - n.time) <= 4) last.push(n);
      else rows.push([n]);
    }
    return rows;
  };

  for (const sec of ordered) {
    const cid = sec.clusterId!;
    const anchor = anchorByCluster.get(cid);
    if (!anchor) {
      anchorByCluster.set(cid, sec);
      continue;
    }
    if (sec.applyReferenceFlow && sec.referencePatternId) continue;
    const red = redLineAt(cur, sec.t0) ?? cur.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const beatMs = red?.beatLength ?? 500;
    const windowMs = Math.min(beatMs * 8, sec.t1 - sec.t0, anchor.t1 - anchor.t0);
    if (windowMs < beatMs * 2) continue;

    const aNotes = cur.notes.filter((n) => n.time >= anchor.t0 && n.time < anchor.t0 + windowMs);
    const bNotes = cur.notes.filter((n) => n.time >= sec.t0 && n.time < sec.t0 + windowMs);
    if (aNotes.length < 4 || bNotes.length < 4) continue;

    const aRows = groupRows(aNotes);
    const bRows = groupRows(bNotes);
    const occ = sec.occurrence ?? 2;
    const shouldMirror = occ % 2 === 0;

    const cand = cloneBeatmap(cur);
    const candWindowNotes = cand.notes.filter((n) => n.time >= sec.t0 && n.time < sec.t0 + windowMs);
    const candRows = groupRows(candWindowNotes);

    let rehomed = 0;
    const limit = Math.min(aRows.length, candRows.length);
    for (let i = 0; i < limit; i++) {
      const ar = aRows[i];
      const br = candRows[i];
      if (ar.length !== br.length) continue;
      const aRel = ar[0].time - anchor.t0;
      const bRel = br[0].time - sec.t0;
      if (Math.abs(aRel - bRel) > 45) continue;
      const targetCols = ar.map((n) => (shouldMirror ? K - 1 - n.column : n.column)).sort((x, y) => x - y);
      const sortedBr = [...br].sort((x, y) => x.column - y.column);
      for (let j = 0; j < sortedBr.length; j++) {
        if (sortedBr[j].column !== targetCols[j]) {
          sortedBr[j].column = targetCols[j];
          rehomed++;
        }
      }
    }
    if (rehomed === 0) continue;

    cand.notes = sortNotes(cand.notes);
    const fixedCand = fixOverlaps(cand);
    if (fixedCand.notes.length !== cur.notes.length) continue;

    const dirtBefore = dirt(cur);
    const dirtAfter = dirt(fixedCand);
    const kinBefore = analyzeKinematics(cur).kinematicsScore;
    const kinAfter = analyzeKinematics(fixedCand).kinematicsScore;
    if (
      dirtAfter.fastJacks <= dirtBefore.fastJacks + 1 &&
      dirtAfter.handImbalance <= dirtBefore.handImbalance + 0.04 &&
      kinAfter >= kinBefore - 1.5
    ) {
      cur = fixedCand;
      report.sectionsLinked++;
      report.notesRehomed += rehomed;
    }
  }

  return { map: cur, report };
}
