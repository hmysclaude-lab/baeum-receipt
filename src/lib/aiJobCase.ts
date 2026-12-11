import { mergeCaseEdits } from './caseMerge.ts';
import type { AiJobDetail, AiJobSummary } from './aiJobsTypes.ts';
import type { StudentCase } from '../types/domain.ts';
import { aiSourceKey, applyRecoveredAiJob, revisionReviewKey } from './aiJobApply.ts';
import { applyItemRevision } from './itemRevision.ts';
import type { AiJobResults } from './aiJobExecute.ts';
import { decodeCaseRow } from './api.ts';
import { getSupabase } from './supabase.ts';
import { computeReviewReasons } from './reviewQueue.ts';

export async function fetchAiCase(id: string, owner: string) {
  const db = getSupabase();
  if (!db) throw new Error('사례 저장소에 연결할 수 없습니다.');
  const {data,error} = await db.from('cases').select('*, case_followups(*)').eq('id',id).eq('teacher_id',owner).maybeSingle();
  if (error) throw new Error('사례를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
  return data ? decodeCaseRow(data) : null;
}

export function hasAppliedAiJob(record: StudentCase, job: AiJobSummary): boolean {
  const stage = record[job.stage] as { appliedAiJobs?: string[] };
  return stage.appliedAiJobs?.includes(job.id) === true;
}

/** While Postgres was processing this request the teacher could still type. Preserve just those edits. */
export function reconcileAiCase(remote: StudentCase, initial?: StudentCase, local?: StudentCase,
  applied?: {job:AiJobSummary;before?:StudentCase}): StudentCase {
  if (!initial || !local || initial === local) return remote;
  let base = remote;
  if (applied?.before) {
    const {job} = applied;
    const key = (c: StudentCase) => job.kind === 'revise-item' && job.targetId
      ? revisionReviewKey(c,job.targetId) : aiSourceKey(c,job.stage,job.kind,job.targetId);
    // Even the conditionally successful SQL write can overlap a newer edit still local to this tab. Restore
    // its pre-write state along with that edit; the unacknowledged result stays in the notification for review.
    if (key(initial) !== key(local)) base = applied.before;
  }
  return mergeCaseEdits(initial,local,base);
}

const fields = {scan:'scan_state', express:'express_state', feedback:'feedback_state', reflect:'reflect_state',
  sourceConfirmed:'source_confirmed',staleStages:'stale_stages'} as const;

export async function applyJobToSavedCase(detail: AiJobDetail, owner: string, consentKey?: string, reviewedRevisionKey?: string) {
  const {job} = detail;
  const db = getSupabase();
  if (!db) throw new Error('사례 저장소에 연결할 수 없습니다.');
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await fetchAiCase(job.caseId,owner);
    if (!saved) return {state:'missing' as const,record:null};
    const stage = saved[job.stage] as typeof saved[typeof job.stage] & { appliedAiJobs?: string[] };
    if (job.applied || hasAppliedAiJob(saved,job)) return {state:'applied' as const,record:saved};
    let updated: StudentCase;
    if (job.kind === 'revise-item') {
      const itemId = job.targetId;
      if (!reviewedRevisionKey || !itemId || !saved.reflect.items.some(it => it.id === itemId)) return {state:'unavailable' as const,record:saved};
      if (revisionReviewKey(saved,itemId) !== reviewedRevisionKey) return {state:'changed' as const,record:saved};
      const draft = detail.result as AiJobResults['revise-item'] | undefined;
      if (!draft?.item) return {state:'unavailable' as const,record:saved};
      updated = {...saved, reflect:applyItemRevision(saved.reflect,itemId,draft.item)};
    } else {
      const currentKey = aiSourceKey(saved,job.stage,job.kind,job.targetId);
      if (currentKey !== (consentKey ?? job.sourceKey)) return {state:'changed' as const,record:saved};
      updated = applyRecoveredAiJob(saved,job,detail.result);
    }
    if (updated === saved) return {state:'unavailable' as const,record:saved};
    Object.assign(updated,{[job.stage]:{...updated[job.stage],appliedAiJobs:[...(stage.appliedAiJobs ?? []).slice(-95),job.id]}});
    const patch: Record<string,unknown> = {};
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      if (updated[key] !== saved[key]) patch[fields[key]] = updated[key];
    }
    patch.has_unconfirmed_support = computeReviewReasons(updated).some(r => r.code === 'support_unconfirmed');
    // Only replace the fields calculated from this exact server version. A simultaneous edit forces a fresh comparison.
    const write = await db.from('cases').update(patch).eq('teacher_id',owner).eq('id',saved.id)
      .eq('updated_at',saved.updatedAt).select('updated_at').maybeSingle();
    if (write.error) throw new Error('AI 결과를 사례에 저장하지 못했습니다. 알림에서 다시 열어 주세요.');
    if (write.data) return {state:'applied' as const,before:saved,record:{...updated,updatedAt:String(write.data.updated_at)} as StudentCase};
  }
  throw new Error('사례가 편집 중입니다. 변경 내용을 확인한 뒤 다시 적용해 주세요.');
}
