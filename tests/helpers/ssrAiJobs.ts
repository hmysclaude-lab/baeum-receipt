import { vi } from 'vitest';
import * as jobs from '../../src/lib/aiJobClient.ts';
import { executeAiJob, type AiTransport } from '../../src/lib/aiJobExecute.ts';
import { applyRecoveredAiJob } from '../../src/lib/aiJobApply.ts';
import { getAccessToken } from '../../src/lib/supabase.ts';
import type { StudentCase } from '../../src/types/domain.ts';

/** SSR has no signed-in app shell or polling loop. Run the submitted job against the test's Worker transport and deliver its result. */
export function connectSsrAiJobs(state: { case: StudentCase }) {
  const transport: AiTransport = async (path, init) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${await getAccessToken()}`);
    const res = await fetch(path, {...init, headers});
    if (!res.ok) throw new Error(`AI route returned ${res.status} on ${path}`);
    return res.json();
  };
  vi.spyOn(jobs, 'runCaseAiJob').mockImplementation(async (target, input) => {
    const result = await executeAiJob(target.kind,input,transport);
    state.case = applyRecoveredAiJob(state.case, {
      ...target, id:crypto.randomUUID(), createdAt:Date.now(), status:'completed', read:false, applied:false,
    },result);
    return result;
  });
}
