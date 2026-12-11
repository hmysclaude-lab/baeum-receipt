import type { HStepsStage } from '../types/domain.ts';

export const AI_JOB_KINDS = [
  'scan',
  'express',
  'feedback',
  'simpler-question',
  'reconstruct',
  'batch',
  'revise-item',
  'redraw-figure',
] as const;
export type AiJobKind = (typeof AI_JOB_KINDS)[number];
export type AiJobStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface AiJobError {
  message: string;
  status: number;
  code?: string;
  tiersAttempted?: string[];
}

export interface AiJobSummary {
  id: string;
  caseId: string;
  stage: HStepsStage;
  kind: AiJobKind;
  targetId?: string;
  sourceKey: string;
  status: AiJobStatus;
  createdAt: number;
  completedAt?: number;
  read: boolean;
  applied: boolean;
  stopRequested?: boolean;
  error?: AiJobError;
}

export interface AiJobRequest {
  requestId: string;
  caseId: string;
  stage: HStepsStage;
  kind: AiJobKind;
  targetId?: string;
  sourceKey: string;
  input: Record<string, unknown>;
}

export interface AiJobDetail {
  job: AiJobSummary;
  result?: unknown;
}
