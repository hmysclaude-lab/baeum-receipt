import type { AiJobDetail, AiJobKind, AiJobSummary } from './aiJobsTypes.ts';
import type { AiJobInputs, AiJobResults } from './aiJobExecute.ts';
import { ApiHttpError, PersonalKeyRequiredClientError, notifyAiFallback, uploadShortTermPhoto } from './api.ts';
import { getSupabase } from './supabase.ts';
import { timeoutSignal } from './timeoutSignal.ts';

type Target<K extends AiJobKind> = Pick<AiJobSummary, 'caseId' | 'stage' | 'sourceKey' | 'targetId'> & {
  kind: K;
  sourceKeyForPhoto?: (slot: 'scan' | 'express', photoId: string) => string;
};
const endpoint = '/api/ai/jobs';
export const AI_JOBS_CHANGED = 'baeum:ai-jobs-changed';
let owner = '';
let prepareCase: ((id: string) => Promise<void>) | null = null;
type CommitReviewedRevision = (detail: AiJobDetail, owner: string, key: string) => Promise<'applied' | 'changed' | 'missing'>;
let commitReviewedRevision: CommitReviewedRevision | undefined;
const resultJobs = new WeakMap<object, string>();
const knownCases = new Map<string, string>();
const fallbackNotified = new Set<string>();
const pendingPhotos = new Map<string, Promise<{ id: string } | null>>();

export function configureAiJobClient(id: string, prepare: typeof prepareCase, commitRevision?: CommitReviewedRevision) {
  if (owner !== id) {
    knownCases.clear();
    fallbackNotified.clear();
    pendingPhotos.clear();
  }
  owner = id;
  prepareCase = prepare;
  commitReviewedRevision = commitRevision;
}

export function trackAiPhotoUpload(data: string, upload: Promise<{ id: string } | null>) {
  if (pendingPhotos.size >= 4) pendingPhotos.delete(pendingPhotos.keys().next().value!);
  pendingPhotos.set(data, upload);
  void upload.catch(() => {
    if (pendingPhotos.get(data) === upload) pendingPhotos.delete(data);
  });
}

function changed() {
  window.dispatchEvent(new Event(AI_JOBS_CHANGED));
}

async function request<T>(suffix: string, init: RequestInit = {}, expectedOwner = owner): Promise<T> {
  const { data } = (await getSupabase()?.auth.getSession()) ?? {};
  if (!expectedOwner || owner !== expectedOwner || data?.session?.user.id !== expectedOwner) {
    throw new ApiHttpError('AI 작업을 확인하려면 교사 계정으로 로그인해 주세요.', 401);
  }
  const res = await fetch(endpoint + suffix, {
    ...init,
    cache: 'no-store',
    signal: timeoutSignal(20_000),
    headers: {
      Authorization: `Bearer ${data.session.access_token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (expectedOwner !== owner) throw new ApiHttpError('로그인 계정이 변경되었습니다.', 401);
  const body = await res.json().catch(() => null);
  if (!res.ok)
    throw new ApiHttpError(
      String(body?.error?.message || body?.error || 'AI 작업을 불러오지 못했습니다.'),
      res.status,
    );
  if (!body || typeof body !== 'object') throw new ApiHttpError('AI 작업 응답을 읽지 못했습니다.', 502);
  return body as T;
}

function transient(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof ApiHttpError && error.status >= 500)
  );
}

export async function listAiJobs(): Promise<AiJobSummary[]> {
  const jobs: AiJobSummary[] = [];
  let cursor: string | undefined;
  const account = owner;
  do {
    const page: { jobs: AiJobSummary[]; nextCursor?: string } = await request(
      cursor ? '?cursor=' + encodeURIComponent(cursor) : '',
      {},
      account,
    );
    jobs.push(...page.jobs);
    cursor = page.nextCursor;
  } while (cursor);
  for (const job of jobs) knownCases.set(job.id, job.caseId);
  return jobs;
}
export async function getAiJob(id: string): Promise<AiJobDetail> {
  const detail = await request<AiJobDetail>('/' + encodeURIComponent(id));
  knownCases.set(id, detail.job.caseId);
  if (detail.result && typeof detail.result === 'object') {
    resultJobs.set(detail.result, id);
    if (!fallbackNotified.has(id)) {
      fallbackNotified.add(id);
      notifyAiFallback(detail.result as Record<string, unknown>);
    }
  }
  return detail;
}
export const getAiJobIdForResult = (result: object) => resultJobs.get(result);
export async function markAiJobRead(id: string) {
  await request('/' + encodeURIComponent(id) + '/read', { method: 'POST' });
  changed();
}
export async function markAiJobApplied(id: string) {
  const account = owner;
  const caseId = knownCases.get(id);
  if (caseId && prepareCase) await prepareCase(caseId);
  await request('/' + encodeURIComponent(id) + '/applied', { method: 'POST' }, account);
  changed();
}
export async function commitAiRevision(id: string, reviewedKey: string) {
  const account = owner;
  const detail = await getAiJob(id);
  if (detail.job.kind !== 'revise-item' || detail.job.status !== 'completed' || account !== owner || !commitReviewedRevision) {
    throw new Error('수정안을 불러오지 못했습니다. 알림에서 다시 열어 주세요.');
  }
  const state = await commitReviewedRevision(detail, account, reviewedKey);
  if (state === 'applied' && !detail.job.applied) await markAiJobApplied(id);
  return state;
}

export async function stopAiJob(id: string) {
  await request('/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
  changed();
}
export async function deleteCaseAiJobs(caseId: string) {
  if (owner) await request('/case/' + encodeURIComponent(caseId), { method: 'DELETE' });
  changed();
}

type PhotoInput = { base64?: string; mimeType?: string; photoId?: string; slot?: 'scan' | 'express' };
async function preparePhoto(
  input: Record<string, unknown>,
  caseId: string,
  stage: string,
  account: string,
  memo: Map<string, Promise<{ id: string } | null>>,
) {
  const photo = input.image as PhotoInput | null | undefined;
  if (!photo) return input;
  let id = photo.photoId;
  if (photo.base64) {
    let upload = pendingPhotos.get(photo.base64) ?? memo.get(photo.base64);
    if (!upload && !id) {
      upload = uploadShortTermPhoto({
        owner: account,
        caseId,
        slot: photo.slot ?? (stage === 'express' ? 'express' : 'scan'),
        base64: photo.base64,
        mimeType: photo.mimeType || 'image/jpeg',
      });
      memo.set(photo.base64, upload);
    }
    if (upload) id = (await upload)?.id;
  }
  if (!id) throw new Error('사진을 서버에 보관한 뒤 AI 요청을 다시 보내 주세요.');
  return { ...input, image: { photoId: id } };
}

export async function runCaseAiJob<K extends AiJobKind>(
  target: Target<K>,
  input: AiJobInputs[K],
  onAccepted?: (job: AiJobSummary) => void,
): Promise<AiJobResults[K]> {
  const account = owner;
  if (!account || !prepareCase) throw new ApiHttpError('교사 로그인이 필요합니다.', 401);
  await prepareCase(target.caseId);
  const memo = new Map<string, Promise<{ id: string } | null>>();
  const data = input as unknown as Record<string, unknown>;
  const prepared = Array.isArray(data.slots)
    ? {
        ...data,
        slots: await Promise.all(data.slots.map((slot) => preparePhoto(slot, target.caseId, target.stage, account, memo))),
      }
    : await preparePhoto(data, target.caseId, target.stage, account, memo);
  const before = (Array.isArray(data.slots) ? data.slots[0] : data)?.image as PhotoInput | null | undefined;
  const ready = (Array.isArray(prepared.slots) ? prepared.slots[0] : prepared)?.image as
    PhotoInput | null | undefined;
  const { sourceKeyForPhoto, ...metadata } = target;
  if (sourceKeyForPhoto && ready?.photoId) {
    metadata.sourceKey = sourceKeyForPhoto(
      before?.slot ?? (target.stage === 'express' ? 'express' : 'scan'),
      ready.photoId,
    );
  }
  const init = {
    method: 'POST',
    body: JSON.stringify({ ...metadata, requestId: crypto.randomUUID(), input: prepared }),
  };
  let accepted: { job: AiJobSummary };
  try {
    accepted = await request('', init, account);
  } catch (error) {
    if (!transient(error)) throw error;
    accepted = await request('', init, account);
  }
  const { job } = accepted;
  knownCases.set(job.id, job.caseId);
  onAccepted?.(job);
  changed();
  const started = Date.now();
  while (owner === account) {
    let detail: AiJobDetail;
    try {
      detail = await getAiJob(job.id);
    } catch (error) {
      if (!transient(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      continue;
    }
    if (detail.job.status === 'completed') {
      changed();
      return detail.result as AiJobResults[K];
    }
    if (detail.job.status === 'failed') {
      changed();
      const err = detail.job.error;
      if (err?.status === 402) throw new PersonalKeyRequiredClientError(err.message, err.tiersAttempted ?? []);
      throw new ApiHttpError(err?.message || 'AI 작업을 마치지 못했습니다.', err?.status || 502);
    }
    await new Promise((resolve) => setTimeout(resolve, Date.now() - started < 15_000 ? 1300 : 4000));
  }
  throw new ApiHttpError('다시 로그인하면 AI 알림에서 결과를 볼 수 있습니다.', 401);
}
