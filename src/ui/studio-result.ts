import type { AdvancedReport } from '../ai/advancedrun';
import type { PostprocessStepTrace } from '../ai/postprocess';
import type { ParamIssue } from '../ai/resolve';
import type { SectionSpec } from '../ai/sections';
import { feelColor, HOTSPOT_LABEL } from '../analysis/feelsummary';
import { rebirthToMsd } from '../analysis/msd';
import { MIX_SHAPES, SHAPE_INFO } from '../analysis/shapes';
import type { Note } from '../core/beatmap';
import type { AudioPlayer } from './audio';
import { icon, setStarText, starBadgeHtml } from './icons';
import { issuesHtml } from './sectionpanel';
import { normalizeMix } from './shapemix';
import { difficultyCurveSvg, radarSvg, barsSvg, targetVsActualSvg, type TargetRow } from './svgviz';
import type { GenRequest, Report } from './worker';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const SKILL_COLORS: Record<string, string> = {
  Stream: '#4fc0ff', Jumpstream: '#7c8cff', Handstream: '#b46cff', Chordstream: '#ff6cd2', Jackspeed: '#ff9a5c',
  Chordjack: '#ff5c6c', Technical: '#4fffd5', LN: '#ffd25a', Slow: '#6b7489',
};

export interface Result {
  report: Report; req: GenRequest; reached: boolean; notes: Note[]; engine: string; ai: boolean;
  /** asked-for style tags and whether the chart shows them */ tagCheck?: { tag: string; matched: boolean }[];
  /** AI Advanced Settings: what they did */ advanced?: AdvancedReport;
  /** settings that contradicted each other and how they were resolved */ issues?: ParamIssue[];
  /** the star fit was limited to keep most of the model's chart */ fitPartial?: boolean;
  /** step-by-step AI post-process audit */ postTrace?: PostprocessStepTrace[];
}

export function initStudioResult(
  audio: AudioPlayer,
  getResult: () => Result | null,
  getSections: () => SectionSpec[],
  fmt: (ms: number) => string,
) {
  // read-only Feel-Scoring of the finished chart (the report computes it after generation; nothing here edits notes)
  const renderFeelCard = (rep: Report) => {
    const f = rep.feel;
    const card = $('r-feel-card');
    card.hidden = !f || !rep.notes;
    if (card.hidden) return;
    $('r-feel-sub').innerHTML = `<span class="feel-badge" style="color:${feelColor(f.score)}">${f.score.toFixed(1)} / 100</span> · ${f.band}`;
    const strip = $('r-feel-strip');
    strip.replaceChildren(...f.windows.map((w) => {
      const s = document.createElement('span');
      s.style.background = feelColor(w.score);
      s.style.flex = String(Math.max(1, w.t1 - w.t0));
      s.title = `${fmt(w.t0)}–${fmt(w.t1)}: ${w.score.toFixed(0)}`;
      s.addEventListener('click', () => audio.seek(w.t0));
      return s;
    }));
    const ss = f.subScores;
    $('r-feel-radar').innerHTML = radarSvg([
      { label: 'Flow', value: ss.flow }, { label: 'Jacks', value: ss.jackComfort, title: `Jack comfort ${ss.jackComfort.toFixed(0)}` },
      { label: 'Hands', value: ss.handBalance, title: `Hand balance ${ss.handBalance.toFixed(0)}` }, { label: 'LN', value: ss.lnIndependence, title: `LN independence ${ss.lnIndependence.toFixed(0)}` },
      { label: 'Rhythm', value: ss.rhythmicCoherence, title: `Rhythm fit ${ss.rhythmicCoherence.toFixed(0)}` }, { label: 'Peak', value: ss.peakComfort, title: `Peak comfort ${ss.peakComfort.toFixed(0)}` },
    ], { max: 100, size: 200, label: 'Feel sub-scores (0–100)' });
    const cell = (label: string, v: number) => `<div class="check ${v >= 55 ? 'ok' : 'warn'}">${icon(v >= 55 ? 'check' : 'alert')}<span>${label}</span><b>${v.toFixed(0)}</b></div>`;
    $('r-feel').innerHTML = [
      cell('Flow', ss.flow), cell('Jack comfort', ss.jackComfort), cell('Hand balance', ss.handBalance),
      cell('LN independence', ss.lnIndependence), cell('Rhythm fit', ss.rhythmicCoherence), cell('Peak comfort', ss.peakComfort),
    ].join('');
    $('r-feel-spots').replaceChildren(...f.hotspots.slice(0, 5).map((h) => {
      const b = document.createElement('button');
      const dot = document.createElement('i'); dot.style.background = feelColor(100 * (1 - Math.min(1, h.severity)));
      const t = document.createElement('b'); t.textContent = fmt(h.timeMs);
      const d = document.createElement('span'); d.textContent = `${HOTSPOT_LABEL[h.kind]} · ${h.detail}`;
      b.append(dot, t, d);
      b.title = 'Jump to this spot';
      b.addEventListener('click', () => audio.seek(h.timeMs));
      return b;
    }));
    const al = rep.alignment;
    const alignCard = $('r-align-card');
    if (alignCard) alignCard.hidden = !al;
    if (al) {
      $('r-align-sub').textContent = `Ranked / Tourney: ${al.alignmentScore.toFixed(1)} / 100 · ${al.band} · Kinematics ${al.kinematicsScore.toFixed(1)}`;
      const ad = al.dimensions;
      $('r-align').innerHTML = [
        cell('Motif', ad.motifConsistency),
        cell('Readability', ad.visualReadability),
        cell('Contrast', ad.dynamicContrast),
        cell('Grammar', ad.patternGrammar),
        cell('Ranked sim', al.rankedSimilarity),
        cell('Kinematics', al.kinematicsScore),
      ].join('');
      const rs = al.regimeShare, fl = al.flows;
      $('r-kin-line').textContent = `Hand regimes chord/slur/split ${Math.round(rs.chord * 100)}/${Math.round(rs.slur * 100)}/${Math.round(rs.split * 100)}% · 2K cyclic flows L${fl.linearCount}/P${fl.parabolicCount}/G${fl.logarithmicCount}/∥${fl.parallelCount} · hidden anchors ${al.hiddenAnchorCount}`;
    }
  };

  /** what the AI Advanced Settings did: scores before/after, edits, forced patterns, breaks */
  const renderAdvanced = (a?: AdvancedReport) => {
    const box = $('r-adv');
    box.hidden = !a;
    if (!a) return;
    const fmtT = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, '0')}`;
    const on = (Object.keys(a.after.parts) as (keyof typeof a.after.parts)[]).filter((k) => a.after.weights[k] > 0);
    const lines: string[] = [];
    lines.push(` · score ${a.before.total.toFixed(1)} → ${a.after.total.toFixed(1)} · ${on.map((k) => `${k} ${a.before.parts[k].toFixed(0)}→${a.after.parts[k].toFixed(0)}`).join(' · ')}`);
    if (a.model.length) lines.push(`Model: ${a.model.join('; ')}`);
    const g = a.cues.groups;
    lines.push(`Heard ${a.cues.count} sounds (estimated: drums ${g.drums}, bass ${g.bass}, vocals ${g.vocals}, melody ${g.melody})${a.cues.stereo ? '' : ', mono'} · ${a.cues.breaks.length} breaks${a.cues.breaks.length ? ` (${a.cues.breaks.slice(0, 6).map((b) => fmtT(b.t0)).join(', ')}${a.cues.breaks.length > 6 ? '…' : ''})` : ''}`);
    if (a.patterns) lines.push(`Forced ${a.patterns.style} patterns on ${a.patterns.rows} rows (${a.patterns.notesBefore} → ${a.patterns.notesAfter} notes${a.patterns.stars ? `, ★ ${a.patterns.stars.before.toFixed(2)} → ${a.patterns.stars.after.toFixed(2)}` : ''}${a.patterns.keptChords ? ', chord sizes kept to stay near your stars' : ''})${a.patterns.tags.length ? ' · ' + a.patterns.tags.map((t) => `${t.tag} ${t.after ? 'in the chart' : t.shapes ? `judged on rhythm, which forcing keeps from the AI (its shapes: ${Math.round(t.shapes.before * 100)}% → ${Math.round(t.shapes.after * 100)}% of rows)` : 'still not clear'}`).join(', ') : ''}`);
    const done = Object.entries(a.refine).filter(([k, v]) => k !== 'rejected' && v).map(([k, v]) => `${k} ${v}`);
    if (done.length) lines.push(`Edits: ${done.join(', ')}`);
    for (const r of a.refine.rejected) lines.push(`Kept as generated (would be harder to play): ${r}`);
    if (a.sections) lines.push(`Sections from candidates: ${a.sections.map((x) => x.candidate + 1).join(' ')}`);
    box.replaceChildren(...lines.map((l, i) => {
      const div = document.createElement('div');
      if (i === 0) { const head = document.createElement('b'); head.textContent = 'Advanced Settings'; div.append(head, l); } else div.textContent = l;
      return div;
    }));
  };

  const renderPostTrace = (pats: HTMLElement, steps?: PostprocessStepTrace[]) => {
    if (steps?.length) {
      const box = document.createElement('div');
      box.className = 'pat-tags post-trace';
      const head = document.createElement('b');
      head.textContent = 'AI post-process trace';
      box.append(head);
      for (const step of steps) {
        const line = document.createElement('div');
        line.className = `pat-tag trace-${step.status}`;
        line.textContent = `${step.step} [${step.status}] · ${step.detail}`;
        box.append(line);
      }
      pats.append(box);
    }
  };

  // ------------------------------------------------------------ result
  const renderResultCard = (res: Result) => {
    const rep = res.report;
    $('st-empty').hidden = true;
    $('st-result').hidden = false;
    $('r-star').innerHTML = starBadgeHtml(rep.stars);
    $('r-version').textContent = `${res.req.metadata.version}`;
    const eng = $('r-engine');
    eng.textContent = res.engine;
    eng.className = `r-engine ${res.ai ? 'ai' : 'rules'}`;
    renderAdvanced(res.advanced);
    const msdInfo = rep.msd ? ` · ${rep.msd.overall.toFixed(1)} MSD (${rep.msd.dominant} ${rep.msd.skillsets[rep.msd.dominant].toFixed(1)})` : '';
    setStarText($('r-sub'), `${res.req.metadata.artist} — ${res.req.metadata.title} · XXY ${rep.stars.toFixed(2)}★ (≈ ${rep.osuStars.toFixed(2)}★ osu!${msdInfo})`
      + (rep.stages ? ` · co-op: player 1 ${rep.stages[0].stars.toFixed(2)}★, player 2 ${rep.stages[1].stars.toFixed(2)}★ (${rep.stages[0].keys}K each; the rating above is both together)` : '')
      + (rep.layout === 'scratch' ? ' · N+1 (scratch lane in column 1)' : ''));
    const stat = (v: string, l: string) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
    $('r-stats').innerHTML = [
      stat(String(rep.notes), 'notes'), stat(rep.nps.toFixed(1), 'avg NPS'), stat(String(rep.peakNps), 'peak NPS'),
      stat(fmt(rep.lengthMs), 'length'), stat(`${Math.round((rep.lns / Math.max(1, rep.notes)) * 100)}%`, 'long notes'), stat(String(Math.round(res.req.bpm)), 'BPM'),
    ].join('');
    $('r-category').textContent = rep.category;
    const mix = Object.entries(rep.mix).filter(([, v]) => v > 0.01).sort((a, b) => b[1] - a[1]);
    const total = mix.reduce((s, [, v]) => s + v, 0) || 1;
    $('r-mix').innerHTML = `<div class="mix-bar">${mix.map(([k, v]) => `<span style="flex:${v};background:${SKILL_COLORS[k] ?? '#888'}" title="${k} ${Math.round((v / total) * 100)}%"></span>`).join('')}</div>`
      + `<div class="mix-legend">${mix.map(([k, v]) => `<span><i style="background:${SKILL_COLORS[k] ?? '#888'}"></i>${k}<b>${Math.round((v / total) * 100)}%</b></span>`).join('')}</div>`;
    // every pattern type, precisely named (the groups above are their sums)
    const pats = $('r-patterns');
    pats.replaceChildren(...rep.patterns.map((p) => {
      const row = document.createElement('div');
      row.className = 'pat-row';
      row.title = p.description;
      const name = document.createElement('span');
      name.className = 'pat-name';
      const sw = document.createElement('i');
      sw.style.background = p.color;
      name.append(sw, document.createTextNode(p.name));
      const share = document.createElement('span');
      share.className = 'pat-share';
      share.textContent = `${Math.round(p.time * 100)}%`;
      const meta = document.createElement('span');
      meta.className = 'pat-meta';
      const len = p.longestMs < 10000 ? `${(p.longestMs / 1000).toFixed(1)} s` : fmt(p.longestMs);
      meta.textContent = [p.group !== p.name ? `${p.group} group` : '', p.speed, `${p.sections} ${p.sections === 1 ? 'section' : 'sections'}`, `longest ${len}`, `peak ${p.peakNps.toFixed(1)} nps`, `${Math.round(p.noteShare * 100)}% of notes`, ...p.details].filter(Boolean).join(' · ');
      row.append(name, share, meta);
      return row;
    }));
    // shapes: how the notes move, against the asked-for mix when there was one
    {
      const sh = rep.shapes;
      const target = res.req.shapeMix ? normalizeMix(res.req.shapeMix) : null;
      $('r-shapes-sub').textContent = target ? `target vs this chart (distance ${Math.round(MIX_SHAPES.reduce((acc, k) => acc + Math.abs(sh.mix[k] - target[k]), 0) * 50)}%)` : '';
      const order = [...MIX_SHAPES].sort((a, b) => Math.max(sh.mix[b], target?.[b] ?? 0) - Math.max(sh.mix[a], target?.[a] ?? 0));
      $('r-shapes').replaceChildren(...order.filter((k) => sh.mix[k] >= 0.005 || (target?.[k] ?? 0) >= 0.005).map((k) => {
        const row = document.createElement('div');
        row.className = 'shape-row';
        row.title = SHAPE_INFO[k].about;
        const name = document.createElement('span');
        name.textContent = SHAPE_INFO[k].name;
        const bar = document.createElement('span');
        bar.className = 'shape-bar';
        const fill = document.createElement('i');
        fill.style.width = `${Math.min(100, sh.mix[k] * 200)}%`;
        bar.append(fill);
        if (target) { const t = document.createElement('b'); t.className = 'shape-target'; t.style.left = `${Math.min(100, target[k] * 200)}%`; t.title = `target ${Math.round(target[k] * 100)}%`; bar.append(t); }
        const val = document.createElement('span');
        val.className = 'shape-val';
        val.textContent = target ? `${Math.round(sh.mix[k] * 100)}% / ${Math.round(target[k] * 100)}%` : `${Math.round(sh.mix[k] * 100)}%`;
        row.append(name, bar, val);
        return row;
      }));
      const pc = (v: number) => `${Math.round(v * 100)}%`;
      const dm = sh.dims;
      const cells: [string, string, string][] = [
        ['Lane movement', pc(dm.movement), 'Mean distance between consecutive rows, as a share of the lane range'],
        ['Direction changes', pc(dm.turns), 'Share of moves that turn back'],
        ['Both hands', pc(dm.twoHands), 'Rows with notes under both hands'],
        ['Hand alternation', pc(dm.handAlternation), 'One-hand rows that switch hands from the row before'],
        ['Adjacent chords', pc(dm.adjacentChords), 'Chords whose columns sit next to each other'],
        ['Symmetric chords', pc(dm.symmetricChords), 'Chords that are their own mirror image'],
        ['Jacks', pc(dm.jacks), 'Rows that repeat a column of the row before'],
        ['Column balance', pc(dm.columnBalance), '100% = every column used equally'],
        ['Repeated shapes', pc(dm.repeatedShapes), 'Rows whose shape appeared in the 16 rows before'],
        ['Grace notes', pc(dm.graces), 'Rows within 1/16 beat of another'],
        ['Notes per row', dm.notesPerRow.toFixed(2), 'Mean chord size'],
        ['Snaps', Object.entries(dm.snaps).filter(([, v]) => v >= 0.02).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${pc(v)}`).join(' · '), 'Share of rows per snap'],
      ];
      $('r-dims').replaceChildren(...cells.map(([l, v, about]) => {
        const c = document.createElement('div');
        c.className = 'dim';
        c.title = about;
        const b = document.createElement('b'); b.textContent = v;
        const span = document.createElement('span'); span.textContent = l;
        c.append(b, span);
        return c;
      }));
    }
    // asked-for style tags: does the chart show them? (the AI's own reading of the tags varies)
    if (res.tagCheck?.length) {
      const box = document.createElement('div');
      box.className = 'pat-tags';
      const head = document.createElement('b');
      head.textContent = 'Asked-for style tags';
      box.append(head);
      for (const c of res.tagCheck) {
        const line = document.createElement('div');
        line.className = `pat-tag ${c.matched ? 'ok' : 'miss'}`;
        line.textContent = `${c.tag} · ${c.matched ? 'found in the chart' : 'not clearly found: try Best of 2-3 or another seed'}`;
        box.append(line);
      }
      pats.append(box);
    }
    renderPostTrace(pats, res.postTrace);
    const d = rep.dirt;
    const check = (ok: boolean, label: string, value: string) => `<div class="check ${ok ? 'ok' : 'warn'}">${icon(ok ? 'check' : 'alert')}<span>${label}</span><b>${value}</b></div>`;
    $('r-clean').innerHTML = [
      check(d.fastJacks < 1 || res.req.style === 'chordjack' || res.req.style === 'auto', 'Fast jacks',
        d.fastJacks < 1 ? 'none' : res.req.style === 'chordjack' || res.req.style === 'auto' ? 'chordjack (intended)' : `${d.fastJacks.toFixed(0)}/1k`),
      check(d.handImbalance < 0.15, 'Hand balance', d.handImbalance < 0.15 ? 'even' : `${Math.round(d.handImbalance * 100)}% off`),
      check(d.tightReleases < 1, 'LN releases', d.tightReleases < 1 ? 'clean' : `${d.tightReleases.toFixed(0)} tight`),
      check(Math.abs(rep.stars - res.req.stars) <= 0.15, 'Star target', `${rep.stars.toFixed(2)} / ${res.req.stars.toFixed(2)}`),
    ].join('');
    renderFeelCard(rep);
    renderTargets(res);
    drawGraph();
    // pattern timeline under the graph (same time axis as the curve)
    const tl = $('r-timeline');
    tl.innerHTML = '';
    const t0 = rep.timeline[0]?.start ?? 0;
    const t1 = Math.max(t0 + 1, ...rep.timeline.map((x) => x.end));
    for (const sec of rep.timeline) {
      const seg = document.createElement('span');
      seg.style.left = `${((sec.start - t0) / (t1 - t0)) * 100}%`;
      seg.style.width = `${Math.max(0.3, ((sec.end - sec.start) / (t1 - t0)) * 100)}%`;
      seg.style.background = sec.color ?? SKILL_COLORS[sec.group] ?? '#888';
      seg.title = `${sec.name} · ${fmt(sec.start)}–${fmt(sec.end)}`;
      tl.append(seg);
    }
  };

  const drawGraph = () => {
    const box = $('r-graph');
    const res = getResult();
    if (!res) return;
    const rep = res.report;
    const secs = getSections();
    box.innerHTML = difficultyCurveSvg(rep.curve, {
      width: Math.max(240, Math.round(box.clientWidth || 640)), height: 130, durationMs: Math.max(rep.lengthMs, audio.durationMs || 0), stars: rep.stars,
      target: { stars: res.req.stars, tolerance: res.req.tolerance ?? 0.1 },
      sections: secs.map((x) => ({ t0: x.t0, t1: x.t1, isBreak: x.isBreak, label: x.name })),
    });
  };
  const moveCurveCursor = (ms: number) => {
    const svg = $('r-graph').querySelector('svg');
    const g = svg?.querySelector('.cv-hover');
    if (!svg || !g) return;
    const dur = Math.max(1, getResult()?.report.lengthMs ?? 1, audio.durationMs || 0);
    const x = ((Math.max(0, Math.min(dur, ms)) / dur) * svg.viewBox.baseVal.width).toFixed(1);
    const ln = g.querySelector('line')!;
    ln.setAttribute('x1', x); ln.setAttribute('x2', x);
    g.setAttribute('visibility', 'visible');
  };
  window.addEventListener('resize', drawGraph);

  /** what was asked for against what came out, plus the resolver's notes; and the MSD skillsets */
  const renderTargets = (res: Result) => {
    const rep = res.report;
    const tol = res.req.tolerance ?? 0.1;
    const msdTarget = rebirthToMsd(res.req.stars);
    const lnShare = rep.notes ? rep.lns / rep.notes : 0;
    const rows: TargetRow[] = [
      { label: 'Stars', actual: rep.stars, target: res.req.stars, lo: res.req.stars - tol, hi: res.req.stars + tol, min: 0, max: Math.max(rep.stars, res.req.stars) * 1.3 + 0.5, unit: '★' },
    ];
    if (rep.msd) rows.push({ label: 'MSD', actual: rep.msd.overall, target: msdTarget, lo: msdTarget - tol * 4.6, hi: msdTarget + tol * 4.6, min: 0, max: Math.max(rep.msd.overall, msdTarget) * 1.3 + 2, digits: 1 });
    if (res.req.lnRatio !== undefined && !res.ai) rows.push({ label: 'LN %', actual: lnShare * 100, target: res.req.lnRatio * 100, min: 0, max: 100, digits: 0, unit: '%' });
    else rows.push({ label: 'LN %', actual: lnShare * 100, min: 0, max: 100, digits: 0, unit: '%' });
    rows.push({ label: 'Peak NPS', actual: rep.peakNps, min: 0, max: Math.max(8, rep.peakNps * 1.3), digits: 0 });
    $('r-targets').innerHTML = targetVsActualSvg(rows, { width: 340 });
    $('r-targets-sub').textContent = Math.abs(rep.stars - res.req.stars) <= tol ? `within ±${tol}` : `${rep.stars > res.req.stars ? '+' : ''}${(rep.stars - res.req.stars).toFixed(2)}★ from the target${res.fitPartial ? ' (star fit limited to keep the AI\'s rhythm)' : ''}`;
    const issues = res.issues ?? [];
    const ib = $('r-issues');
    ib.hidden = !issues.length;
    ib.innerHTML = issues.length ? `<div class="issues-head">${icon('alert')}Resolved ${issues.length} setting conflict${issues.length === 1 ? '' : 's'}</div>${issuesHtml(issues)}` : '';
    const card = $('r-msd-card');
    card.hidden = !rep.msd;
    if (rep.msd) {
      const sk = rep.msd.skillsets as unknown as Record<string, number>;
      const names: [string, string][] = [['stream', 'Stream'], ['jumpstream', 'JS'], ['handstream', 'HS'], ['stamina', 'Stamina'], ['jackspeed', 'Jack'], ['chordjack', 'CJ'], ['technical', 'Tech']];
      const axes = names.filter(([k]) => sk[k] !== undefined).map(([k, l]) => ({ label: l, value: sk[k], target: msdTarget, title: `${l} ${sk[k].toFixed(1)} MSD (target overall ${msdTarget.toFixed(1)})` }));
      const max = Math.max(msdTarget, ...axes.map((a) => a.value)) * 1.15 + 1;
      $('r-msd-radar').innerHTML = radarSvg(axes, { max, size: 210, label: 'MSD skillsets against the target' });
      $('r-msd-bars').innerHTML = barsSvg(axes.map((a) => ({ label: a.label, value: a.value, max, target: msdTarget, display: a.value.toFixed(1), tone: a.label === names.find(([k]) => k === rep.msd!.dominant)?.[1] ? 'ok' : undefined })), { width: 200, labelW: 58, valueW: 34, label: 'MSD per skillset' });
      $('r-msd-sub').textContent = `${rep.msd.overall.toFixed(1)} overall · ${rep.msd.dominant} leads · ring = target ${msdTarget.toFixed(1)}`;
    }
  };

  // ------------------------------------------------------------ export + editor
  return { renderResultCard, moveCurveCursor };
}
