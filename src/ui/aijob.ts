/** Follow an AI generation job of the local app server (GET /api/ai/jobs/:id/events). */
import type { AdvancedReport } from '../ai/advancedrun';
import type { PostprocessStepTrace } from '../ai/postprocess';
import type { ParamIssue } from '../ai/resolve';
import type { SeamFixReport } from '../ai/sections';
import type { GeneratedSectionStat } from './sectionpanel';
import { followStatus } from './sseclient';

/** what the server sends for a job (aiStatus in src/cli.ts) */
export interface AiJobStatus {
  state: 'running' | 'done' | 'error' | 'cancelled';
  seconds: number;
  log?: string[];
  osu?: string;
  styleCheck?: { tag: string; matched: boolean; score?: number; judgedOn?: 'rhythm' }[];
  removedOverlaps?: number;
  stars?: number;
  fitFrom?: number;
  fitPartial?: boolean;
  candidates?: { scores: number[]; picked: number };
  advanced?: AdvancedReport;
  seamFixes?: SeamFixReport;
  sectionSummary?: GeneratedSectionStat[];
  issues?: ParamIssue[];
  postTrace?: PostprocessStepTrace[];
  error?: string;
}

/** resolves with the job's final status; `onRunning` sees every update while it runs */
export function followAiJob(id: string, headers: Record<string, string>, onRunning: (status: AiJobStatus) => void): Promise<AiJobStatus> {
  return followStatus<AiJobStatus>(`api/ai/jobs/${id}/events`, headers, onRunning);
}
