import { getKeys } from '../core/beatmap';
import * as T from '../tools/transforms';
import { rebirthToOfficial } from '../tools/difficultyfit';
import { classifyPatterns, notesOfType, summarize, describeTags, PATTERN_INFO, type PatternType } from '../analysis/patterns';
import { feelSummary, feelColor, HOTSPOT_LABEL } from '../analysis/feelsummary';
import { evaluateTourneyAlignment } from '../analysis/tourneyalign';
import { computeMsd } from '../analysis/msd';
import { auditChartMod, applySurgicalModFix, applySafeModFixes, type ModAuditReport } from '../analysis/modcheck';
import { auditSectionContrast, enforceSectionCeilings } from '../automap/songceiling';
import type { AudioProfile } from '../automap/audiofeatures';
import { AudioPlayer } from './audio';
import { fmtTime, type Editor } from './editor';
import { icon } from './icons';
import { barsSvg, radarSvg } from './svgviz';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function initEditorAnalysis(editor: Editor, audio: AudioPlayer, status: (msg: string) => void, getAudioProfile: () => AudioProfile | null) {
  // ------------------------------------------------------------------ check panel

  function renderCheck() {
    const s = T.stats(editor.map);
    $('stats').textContent = [
      `${s.keys}K  ·  ${s.mainBpm} BPM  ·  OD ${editor.map.difficulty.get('OverallDifficulty')}  ·  HP ${editor.map.difficulty.get('HPDrainRate')}`,
      `notes ${s.notes}   rice ${s.rice}   LN ${s.lns} (${s.lnPercent.toFixed(1)}%)`,
      `length ${fmtTime(s.lastTime)}   drain ${s.drainSeconds.toFixed(0)}s`,
      `NPS avg ${s.avgNps.toFixed(2)}   peak ${s.peakNps}`,
      ...(s.notes ? [(() => {
        const msd = computeMsd(editor.map);
        const topSkills = (Object.entries(msd.skillsets) as [string, number][]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ');
        return `stars ${msd.xxySr.toFixed(2)} (XXY SR)  ~ ${rebirthToOfficial(msd.xxySr, s.lnPercent / 100).toFixed(2)} osu!  ·  ${msd.overall.toFixed(1)} MSD (${topSkills})`;
      })()] : []),
      `jacks ${s.jacks}`,
      `per column  ${s.columnCounts.join(' · ')}`,
      `chords      ${s.chordSizes.map((c, i) => (c ? `${i + 1}:${c}` : '')).filter(Boolean).join('  ')}`,
    ].join('\n');
    const list = $('issues');
    list.innerHTML = '';
    const issues = T.validate(editor.map);
    if (!issues.length) list.innerHTML = '<div class="muted">No problems found.</div>';
    for (const i of issues.slice(0, 500)) {
      const d = document.createElement('div');
      d.className = `item ${i.severity}`;
      d.innerHTML = `${icon(i.severity === 'error' ? 'alert' : 'info', { cls: 'ic-inline sev' })}<span>${fmtTime(i.time)}</span><span class="muted">${i.column !== undefined ? `col ${i.column + 1}` : ''}</span><span class="grow">${i.message}</span>`;
      d.addEventListener('click', () => {
        editor.seek(i.time);
        editor.selected = new Set(editor.map.notes.filter((n) => n.time === i.time && (i.column === undefined || n.column === i.column)));
      });
      list.append(d);
    }
  }
  $('check-run').addEventListener('click', () => { renderCheck(); runModCheck(); });

  let lastModReport: ModAuditReport | null = null;
  function runModCheck() {
    const rep = auditChartMod(
      editor.map,
      audio.samples ? { pcm: audio.samples, rate: AudioPlayer.ANALYSIS_RATE } : null,
    );
    lastModReport = rep;
    const parts = [
      `Mod score ${rep.modScore.toFixed(1)}/100`,
      rep.syncScore !== null ? `Beat-sync ${rep.syncScore.toFixed(1)}/100` : 'open audio for ghost-note & missed-accent checks',
      `${rep.issues.length} item${rep.issues.length === 1 ? '' : 's'} (${rep.fixableCount} surgically fixable)`,
    ];
    $('mod-summary').textContent = parts.join(' · ');
    const fixAll = $('mod-fix-all');
    const safeCount = rep.issues.filter((i) => i.fix && i.fix.action !== 'add-note').length;
    fixAll.hidden = safeCount === 0;
    fixAll.textContent = `Fix safe issues (${safeCount})`;
    const box = $('mod-issues');
    box.replaceChildren();
    if (!rep.issues.length) {
      box.innerHTML = '<div class="muted">No modding or beat-sync issues found.</div>';
      renderSectionAudit();
      return;
    }
    for (const it of rep.issues.slice(0, 120)) {
      const row = document.createElement('div');
      row.className = `item mod-item ${it.severity}`;
      const t = document.createElement('span'); t.textContent = fmtTime(it.timeMs);
      const msg = document.createElement('span'); msg.className = 'grow'; msg.textContent = it.message;
      const sev = document.createElement('span'); sev.className = 'sev'; sev.innerHTML = icon(it.severity === 'suggestion' ? 'info' : 'alert', { cls: 'ic-inline' });
      row.append(sev, t, msg);
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        editor.seek(it.timeMs);
      });
      if (it.fix) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mod-fix-btn';
        btn.textContent = it.fix.action === 'add-note' ? '+ Add' : it.fix.action === 'delete-note' ? 'Delete' : 'Fix';
        btn.title = 'Apply surgical single-note edit (Ctrl+Z undoes)';
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const fixed = applySurgicalModFix(editor.map, it);
          editor.commit(fixed, `Mod fix (${it.kind}) at ${fmtTime(it.timeMs)}`);
          runModCheck();
        });
        row.append(btn);
      }
      box.append(row);
    }
    renderSectionAudit();
  }
  function renderSectionAudit() {
    const wrap = $('sec-audit-wrap');
    if (!wrap) return;
    if (!audio.samples) { wrap.hidden = true; return; }
    const profile = getAudioProfile();
    if (!profile) { wrap.hidden = true; return; }
    wrap.hidden = false;
    const red = editor.map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const bpm = red ? 60000 / red.beatLength : 140;
    const audit = auditSectionContrast(editor.map, profile, { bpm, keys: getKeys(editor.map) });
    const c = audit.ceiling;
    $('sec-audit-summary').textContent = audit.contrastOk
      ? `${c.genre} · Natural ceiling ≤ ${c.recommendedMaxSr.toFixed(2)}★ (${c.recommendedMaxMsd.toFixed(1)} MSD) · Section contrast looks balanced.`
      : `${c.genre} · Natural ceiling ≤ ${c.recommendedMaxSr.toFixed(2)}★ (${c.recommendedMaxMsd.toFixed(1)} MSD) · ${audit.overmappedCount} over-stuffed section${audit.overmappedCount === 1 ? '' : 's'}${audit.flatContrast ? ' (flat Calm/Climax contrast)' : ''}.`;
    const trimBtn = $<HTMLButtonElement>('mod-trim-overmap');
    trimBtn.hidden = audit.contrastOk;
    const list = $('sec-audit-list');
    list.replaceChildren();
    for (const r of audit.rows) {
      const row = document.createElement('div');
      row.className = `item sec-audit-row ${r.overmapped ? 'warn' : ''}`;
      const t = document.createElement('span'); t.textContent = fmtTime(r.t0);
      const txt = document.createElement('span'); txt.className = 'grow';
      txt.textContent = `${r.label} · ${r.actualNps.toFixed(1)}/${r.maxNps.toFixed(1)} NPS · chord ${r.actualMaxChord}/${r.maxChordSize}`;
      const b = document.createElement('span');
      b.className = `sec-audit-badge ${r.overmapped ? 'over' : 'ok'}`;
      b.textContent = r.status === 'ok' ? 'OK' : r.status === 'flat-contrast' ? 'FLAT' : r.status === 'over-chord' ? 'CHORD' : 'OVER';
      row.append(t, txt, b);
      row.addEventListener('click', () => editor.seek(r.t0));
      list.append(row);
    }
  }
  $('mod-run').addEventListener('click', runModCheck);
  $('mod-fix-all').addEventListener('click', () => {
    if (!lastModReport) return;
    const { map: fixed, applied } = applySafeModFixes(editor.map, lastModReport.issues);
    if (!applied) { status('No safe surgical fixes to apply.'); return; }
    editor.commit(fixed, `Applied ${applied} surgical mod fixes`);
    runModCheck();
  });
  $('mod-trim-overmap').addEventListener('click', () => {
    if (!audio.samples) return;
    const profile = getAudioProfile();
    if (!profile) return;
    const red = editor.map.timingPoints.find((tp) => tp.uninherited && tp.beatLength > 0);
    const bpm = red ? 60000 / red.beatLength : 140;
    const res = enforceSectionCeilings(editor.map, profile, { bpm, keys: getKeys(editor.map), respectCeiling: true });
    if (!res.trimmedNotes) { status('Sections are already within their natural ceilings.'); return; }
    editor.commit(res.map, `Trimmed ${res.trimmedNotes} over-stuffed notes across sections`);
    renderCheck();
    runModCheck();
    status(`Anti-overmap trimmed ${res.trimmedNotes} notes (${res.trimmedChords} chord bloat, ${res.thinnedQuietRows} quiet filler) — Ctrl+Z undoes.`);
  });

  // ------------------------------------------------------------------ patterns panel

  const ALL_TYPES = Object.keys(PATTERN_INFO) as PatternType[];
  for (const t of ALL_TYPES) {
    $<HTMLSelectElement>('pat-type').add(new Option(PATTERN_INFO[t].name, t));
    $<HTMLSelectElement>('pat-filter').add(new Option(PATTERN_INFO[t].name, t));
  }

  let patternTimer = 0;
  const BIG_MAP = 15000;
  let bigMapNotified = false;
  /** the map changed without a new analysis: drop the feel overlay rather than show numbers for an older map */
  function staleFeel() {
    if (!editor.feel) return;
    editor.feel = null;
    $('feel-ed-score').textContent = 'out of date: press Analyse';
    $('feel-ed-score').style.color = '';
  }
  function schedulePatterns() {
    if (!$<HTMLInputElement>('pat-auto').checked) { staleFeel(); return; }
    // big maps: analysing on every edit would make editing stutter, so switch it off once
    if (editor.map.notes.length > BIG_MAP) {
      if (!bigMapNotified) {
        bigMapNotified = true;
        $<HTMLInputElement>('pat-auto').checked = false;
        status(`Large map (${editor.map.notes.length} notes): pattern analysis now runs only when you press Analyse.`);
      }
      staleFeel();
      return;
    }
    clearTimeout(patternTimer);
    patternTimer = window.setTimeout(runPatterns, 400);
  }

  function esc(s: string) { return s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`); }

  function runPatterns() {
    const r = classifyPatterns(editor.map);
    editor.patterns = r;
    $('pat-summary').textContent = r.sections.length
      ? `${r.keys}K · ${r.sections.length} sections · ${summarize(r, 3)}`
      : 'No notes to analyse.';

    const slotName = { RC: 'Rice', LN: 'LN', HB: 'Hybrid', SV: 'SV' }[r.slot];
    $('pat-category').innerHTML = r.sections.length
      ? `${esc(r.category)}<span class="slot" title="tournament slot by rules">${slotName}</span>` : '';
    const tags = $('pat-tags');
    tags.innerHTML = r.suggestedTags.length ? '' : '<div class="muted">No tags fit strongly.</div>';
    for (const t of r.suggestedTags) {
      const d = document.createElement('div');
      d.className = 'tag';
      d.innerHTML = `<code>${esc(t.tag)}</code><span class="score">${t.score !== undefined ? t.score.toFixed(2) : ''}</span><span class="why">${esc(t.reason)}</span>`;
      tags.append(d);
    }

    const bars = $('pat-bars');
    bars.innerHTML = r.dominant.length ? barsSvg(r.dominant.map((t) => {
      const info = PATTERN_INFO[t];
      const pct = (r.byTime[t] ?? 0) * 100;
      return { label: info.name, value: pct, max: 100, color: info.color, display: `${pct.toFixed(1)}%`, title: `${info.description} — ${((r.byNotes[t] ?? 0) * 100).toFixed(1)}% of notes` };
    }), { width: 300, labelW: 104, valueW: 44, label: 'Pattern share of the chart' }) : '';
    $('pat-groups').innerHTML = Object.entries(r.byGroup)
      .sort((a, b) => b[1]! - a[1]!)
      .map(([g, v]) => `<span class="chip">${g} ${Math.round(v! * 100)}%</span>`).join('');

    renderPatternList();
    renderEditorFeel();
  }

  /** read-only Feel-Scoring of the whole map, shown in the Patterns panel and on the editor overview */
  function renderEditorFeel() {
    const f = editor.map.notes.length ? feelSummary(editor.map, { maxHotspots: 12 }) : null;
    editor.feel = f;
    const score = $('feel-ed-score');
    if (!f) {
      editor.kinematics = null;
      score.textContent = '';
      $('feel-ed-strip').replaceChildren();
      $('feel-ed-subs').innerHTML = '';
      $('feel-ed-spots').replaceChildren();
      $('align-ed-row').textContent = 'Ranked / Tourney alignment';
      $('align-ed-dims').innerHTML = '';
      $('kin-ed-row').textContent = 'Hand kinematics & flow';
      $('kin-ed-spots').replaceChildren();
      return;
    }
    score.textContent = `${f.score.toFixed(1)} / 100 · ${f.band}`;
    score.style.color = feelColor(f.score);
    $('feel-ed-strip').replaceChildren(...f.windows.map((w) => {
      const s = document.createElement('span');
      s.style.background = feelColor(w.score);
      s.style.flex = String(Math.max(1, w.t1 - w.t0));
      s.title = `${fmtTime(w.t0)}–${fmtTime(w.t1)}: ${w.score.toFixed(0)}`;
      s.addEventListener('click', () => editor.seek(w.t0));
      return s;
    }));
    const ss = f.subScores;
    const subs = [['flow', ss.flow], ['jack comfort', ss.jackComfort], ['hand balance', ss.handBalance], ['LN independence', ss.lnIndependence], ['rhythm fit', ss.rhythmicCoherence], ['peak comfort', ss.peakComfort]] as const;
    $('feel-ed-subs').innerHTML = subs.map(([k, v]) => `<span class="chip ${v >= 55 ? 'ok' : 'warn'}">${icon(v >= 55 ? 'check' : 'alert', { cls: 'ic-inline' })}${k} ${v.toFixed(0)}</span>`).join('');
    const radar = document.getElementById('feel-ed-radar');
    if (radar) radar.innerHTML = radarSvg(subs.map(([k, v]) => ({ label: k.split(' ')[0].replace(/^./, (c) => c.toUpperCase()), value: v, title: `${k} ${v.toFixed(0)}` })), { max: 100, size: 190, label: 'Feel sub-scores (0–100)' });
    $('feel-ed-spots').replaceChildren(...f.hotspots.map((h) => {
      const b = document.createElement('button');
      const dot = document.createElement('i'); dot.style.background = feelColor(100 * (1 - Math.min(1, h.severity)));
      const t = document.createElement('b'); t.textContent = fmtTime(h.timeMs);
      const d = document.createElement('span'); d.textContent = `${HOTSPOT_LABEL[h.kind]} · ${h.detail}`;
      b.append(dot, t, d);
      b.title = 'Jump to this spot';
      b.addEventListener('click', () => editor.seek(h.timeMs));
      return b;
    }));
    const al = evaluateTourneyAlignment(editor.map);
    const ad = al.dimensions;
    $('align-ed-row').textContent = `Ranked / Tourney: ${al.alignmentScore.toFixed(1)} / 100 · ${al.band} (dist sim ${al.rankedSimilarity.toFixed(0)}%)`;
    $('align-ed-dims').innerHTML = ([['motif', ad.motifConsistency], ['readability', ad.visualReadability], ['contrast', ad.dynamicContrast], ['grammar', ad.patternGrammar]] as const)
      .map(([k, v]) => `<span class="chip">${k} ${v.toFixed(0)}</span>`).join('');
    const kin = al.kinematics, gf = kin.geometricFlows, rs = kin.regimeShare;
    editor.kinematics = kin;
    $('kin-ed-row').textContent = `Kinematics: ${kin.kinematicsScore.toFixed(1)} / 100 · ${Math.round(rs.chord * 100)}/${Math.round(rs.slur * 100)}/${Math.round(rs.split * 100)}% · L${gf.linearCount}/P${gf.parabolicCount}/G${gf.logarithmicCount}/∥${gf.parallelCount} · anchors ${kin.hiddenAnchors.length}`;
    $('kin-ed-spots').replaceChildren(...kin.strainSpots.slice(0, 12).map((s) => {
      const b = document.createElement('button');
      const dot = document.createElement('i');
      dot.style.background = s.kind === 'hidden-anchor' ? '#f59e0b' : '#ff5f7e';
      const t = document.createElement('b'); t.textContent = fmtTime(s.timeMs);
      const d = document.createElement('span'); d.textContent = s.detail;
      b.append(dot, t, d);
      b.title = 'Jump to spot and highlight on lanes';
      b.addEventListener('click', () => {
        if (!editor.showKinematics) {
          editor.showKinematics = true;
          $<HTMLInputElement>('kin-ed-show').checked = true;
        }
        editor.seek(s.timeMs);
      });
      return b;
    }));
  }

  function renderPatternList() {
    const r = editor.patterns;
    const list = $('pat-list');
    list.innerHTML = '';
    if (!r) return;
    const min = Number($<HTMLInputElement>('pat-min').value) || 1;
    const filter = $<HTMLSelectElement>('pat-filter').value;
    const shown = r.sections.filter((s) => s.rows >= min && (!filter || s.type === filter));
    for (const s of shown.slice(0, 400)) {
      const info = PATTERN_INFO[s.type];
      const d = document.createElement('div');
      d.className = 'item pat';
      d.style.borderLeftColor = info.color;
      const t = describeTags(s);
      const extra = t ? ` · ${t}` : '';
      d.innerHTML = `<span>${fmtTime(s.start)}</span><span class="grow">${esc(info.name)} <span class="muted">${esc(s.speed)} · ${s.notes} notes · ${s.nps.toFixed(1)} nps${extra}</span></span>`;
      d.title = info.description;
      d.addEventListener('click', () => {
        editor.seek(s.start);
        editor.selected = new Set(r.rows.slice(s.firstRow, s.lastRow + 1).flatMap((row) => row.notes));
        status(`Selected ${editor.selected.size} notes: ${info.name} ${fmtTime(s.start)}–${fmtTime(s.end)}`);
      });
      list.append(d);
    }
    if (!shown.length) list.innerHTML = '<div class="muted">No sections match.</div>';
  }

  $('pat-run').addEventListener('click', runPatterns);
  $('pat-min').addEventListener('input', renderPatternList);
  $('pat-filter').addEventListener('change', renderPatternList);
  $<HTMLInputElement>('pat-lane').addEventListener('change', (e) => { editor.showPatterns = (e.target as HTMLInputElement).checked; });
  $<HTMLInputElement>('feel-ed-show').addEventListener('change', (e) => { editor.showFeel = (e.target as HTMLInputElement).checked; });
  $<HTMLInputElement>('kin-ed-show').addEventListener('change', (e) => { editor.showKinematics = (e.target as HTMLInputElement).checked; });
  $('pat-select').addEventListener('click', () => {
    const r = editor.patterns ?? classifyPatterns(editor.map);
    const t = $<HTMLSelectElement>('pat-type').value as PatternType;
    editor.selected = new Set(notesOfType(r, t));
    status(`Selected ${editor.selected.size} notes in ${PATTERN_INFO[t].name} sections`);
  });

  return { renderCheck, runPatterns, schedulePatterns };
}
