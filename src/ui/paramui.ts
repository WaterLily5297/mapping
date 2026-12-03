/**
 * Small pieces of the parameter UI: "where does this act" chips (before the model / when picking
 * the candidate / after generation) and the live conflict summary.
 */
import { STAGE_LABEL, type ParamIssue, type ParamStage } from '../ai/resolve';
import { icon, type IconName } from './icons';

const STAGE_ICON: Record<ParamStage, IconName> = { 'pre-inference': 'spark', selection: 'funnel', 'post-process': 'edit' };
const STAGE_SHORT: Record<ParamStage, string> = { 'pre-inference': 'Model', selection: 'Pick', 'post-process': 'Post' };
const STAGE_ABOUT: Record<ParamStage, string> = {
  'pre-inference': 'Acts before the model runs: it changes what V32 (or the rules engine) is asked for.',
  selection: 'Acts when choosing between candidates (Best of N, section-wise picking).',
  'post-process': 'Acts after generation: careful edits to the finished chart.',
};

export const isStage = (x: string): x is ParamStage => x === 'pre-inference' || x === 'selection' || x === 'post-process';

/** chips for the stages a setting acts in (pure markup) */
export function stageChipsHtml(stages: readonly ParamStage[]): string {
  return stages.map((st) => `<span class="stage-chip stage-${st}" title="${STAGE_ABOUT[st]}">${icon(STAGE_ICON[st])}${STAGE_SHORT[st]}</span>`).join('');
}

/** fill every `.stage-chips[data-stages="a b"]` placeholder under root */
export function decorateStageChips(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('.stage-chips[data-stages]').forEach((el) => {
    const stages = (el.dataset.stages ?? '').split(/[\s,]+/).filter(isStage);
    el.innerHTML = stageChipsHtml(stages);
    el.setAttribute('aria-label', `Acts ${stages.map((s) => STAGE_LABEL[s]).join(', ')}`);
  });
}

/** one line summary for a badge: "2 conflicts resolved" etc. */
export function issueSummary(issues: readonly ParamIssue[]): { text: string; severity: 'warn' | 'info' | 'none' } {
  if (!issues.length) return { text: 'No conflicts', severity: 'none' };
  const warn = issues.filter((i) => i.severity === 'warn').length;
  return {
    text: warn ? `${warn} conflict${warn === 1 ? '' : 's'} resolved${issues.length > warn ? ` · ${issues.length - warn} note${issues.length - warn === 1 ? '' : 's'}` : ''}` : `${issues.length} note${issues.length === 1 ? '' : 's'}`,
    severity: warn ? 'warn' : 'info',
  };
}
