import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCaseStore } from '../src/hooks/useCaseStore.ts';
import { applyJobToSavedCase, hasAppliedAiJob, reconcileAiCase } from '../src/lib/aiJobCase.ts';
import { applyRecoveredAiJob, caseAiTarget, revisionReviewKey } from '../src/lib/aiJobApply.ts';
import { createBlankCase, SAMPLE_CASE_DATA } from '../src/lib/offlineHsteps.ts';
import * as api from '../src/lib/api.ts';
import * as auth from '../src/lib/supabase.ts';
import type { AiJobSummary } from '../src/lib/aiJobsTypes.ts';
import type { StudentCase } from '../src/types/domain.ts';

afterEach(() => vi.restoreAllMocks());

function feedback() {
  const before = createBlankCase(SAMPLE_CASE_DATA.unitId);
  before.express.result = structuredClone(SAMPLE_CASE_DATA.express);
  const job: AiJobSummary = { ...caseAiTarget(before,'feedback','feedback'),id:'completed',read:false,applied:false,status:'completed',createdAt:1 };
  const saved = applyRecoveredAiJob(before,job,{result:SAMPLE_CASE_DATA.feedback});
  Object.assign(saved.feedback,{appliedAiJobs:[job.id]});
  return {before,job,saved};
}

function setupStore() {
  let store!: ReturnType<typeof useCaseStore>;
  function CaseHarness() { store = useCaseStore(() => undefined); return null; }
  renderToString(createElement(CaseHarness));
  return store;
}

describe('AI result and concurrent case editing', () => {
  it('never uploads a queued classroom photo under the next teacher’s session', async () => {
    const upload = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'photo' }));
    const getSession = vi.fn().mockResolvedValue({ data: { session: { user: { id: 'teacher-b' }, access_token: 'token-b' } } });
    vi.spyOn(auth, 'getSupabase').mockReturnValue({ auth: { getSession } } as unknown as ReturnType<typeof auth.getSupabase>);
    const photo = { owner: 'teacher-a', slot: 'scan' as const, caseId: null, base64: 'synthetic', mimeType: 'image/jpeg' };
    expect(await api.uploadShortTermPhoto(photo)).toBeNull();
    expect(upload).not.toHaveBeenCalled();
    getSession.mockResolvedValueOnce({ data: { session: { user: { id: 'teacher-a' }, access_token: 'token-a' } } });
    expect(await api.uploadShortTermPhoto(photo)).toMatchObject({ id: 'photo' });
    expect(new Headers(upload.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer token-a');
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('keeps new feedback and its marker when the teacher edits the message in that stage during the write', () => {
    const {before,job,saved} = feedback();
    const local = {...before,feedback:{...before.feedback,teacherMessage:'직접 쓴 격려'}};
    const received = reconcileAiCase(saved,before,local,{job,before});
    expect(received.feedback.teacherMessage).toBe('직접 쓴 격려');
    expect(received.feedback.result).toEqual(SAMPLE_CASE_DATA.feedback);
    expect(hasAppliedAiJob(received,job)).toBe(true);
  });

  it('restores the previous result and leaves the new draft unacknowledged when its source changes during the write', () => {
    const {before,job,saved} = feedback();
    const local = {...before,express:{...before.express,memo:'방금 수정한 근거'}};
    const received = reconcileAiCase(saved,before,local,{job,before});
    expect(received.express.memo).toBe(local.express.memo);
    expect(received.feedback.result).toBeNull();
    expect(hasAppliedAiJob(received,job)).toBe(false);
  });

  it('preserves a different item edited or deleted while new items arrive', () => {
    const c = createBlankCase();
    const existing = structuredClone(SAMPLE_CASE_DATA.reconstructed[0]);
    c.reflect.items = [existing,{...existing,id:'deleted'}];
    const local = {...c,reflect:{...c.reflect,items:[{...existing,title:'수정함'}]}};
    const remote = {...c,reflect:{...c.reflect,items:[{...existing,id:'new'},...c.reflect.items]}};
    const merged = reconcileAiCase(remote,c,local);
    expect(merged.reflect.items.map(x => x.id)).toEqual(['new',existing.id]);
    expect(merged.reflect.items[1].title).toBe('수정함');
  });

  it('puts an apply behind newer saves and supersedes stale whole-case saves already queued behind the apply', async () => {
    const {before,job,saved} = feedback();
    const store = setupStore();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const written: StudentCase[] = [];
    vi.spyOn(api,'saveCaseRecord').mockImplementation(async c => {
      if (!written.length) { entered.resolve(); await release.promise; }
      written.push(c);
      return c;
    });
    store.startNewCase(before);
    store.updateActiveCase(c => ({...c, studentLabel:'이름 수정'}));
    const enterApply = Promise.withResolvers<void>();
    const finishApply = Promise.withResolvers<void>();
    const apply = store.runAiCaseChange(before.id, async () => {
      expect(written.at(-1)?.title).toBe('새 제목');
      const initial = store.activeRef.current;
      enterApply.resolve();
      await finishApply.promise;
      return store.receiveAiCase({...saved,title:initial.title,studentLabel:initial.studentLabel}, initial, {job,before});
    });
    await entered.promise;
    store.updateActiveCase(c => ({...c, title:'새 제목'}));
    release.resolve();
    await enterApply.promise;
    store.updateActiveCase(c => ({...c,feedback:{...c.feedback,teacherMessage:'교사의 메모'}}));
    store.flushPendingSaves();
    finishApply.resolve();
    await apply;
    await store.prepareCaseForAi(before.id);
    expect(written.at(-1)?.feedback).toMatchObject({ teacherMessage:'교사의 메모',result:SAMPLE_CASE_DATA.feedback,appliedAiJobs:[job.id] });
  });
  it('rebases an older device’s ordinary save over the AI result committed on another device', async () => {
    const {before,job,saved} = feedback();
    before.updatedAt = '2026-12-10T00:00:00.000Z';
    const otherDeviceStamp = '2026-12-10T00:02:00.000Z';
    const afterSaveStamp = '2026-12-10T00:03:00.000Z';
    const owner = crypto.randomUUID();
    const row = {
      id:before.id, teacher_id:owner, title:saved.title, current_stage:saved.currentStage, updated_at:otherDeviceStamp,
      created_at:before.createdAt, student_label:saved.studentLabel, unit_id:saved.unitId, school_level:saved.schoolLevel,
      scan_state:saved.scan, express_state:saved.express, reflect_state:saved.reflect, feedback_state:saved.feedback, case_followups:[],
    };
    const writes: Record<string,unknown>[] = [];
    const versions: string[] = [];
    const sb = {
      auth: {getSession: async () => ({data:{session:{user:{id:owner}}}})},
      from() {
        let patch: Record<string,unknown> | undefined;
        const where = new Map<string,string>();
        const query = {
          update(value:Record<string,unknown>) { patch=value; return this; },
          eq(name:string,value:string) { where.set(name,value); return this; },
          select() { return this; },
          async maybeSingle() {
            expect(where.get('id')).toBe(before.id);
            expect(where.get('teacher_id')).toBe(owner);
            if (!patch) return {data:row,error:null};
            const stamp = where.get('updated_at')!;
            versions.push(stamp);
            if (stamp !== row.updated_at) return {data:null,error:null};
            writes.push(patch);
            return {data:{id:before.id,created_at:row.created_at,updated_at:afterSaveStamp},error:null};
          },
        };
        return query;
      },
    };
    vi.spyOn(auth,'getSupabase').mockReturnValue(sb as unknown as ReturnType<typeof auth.getSupabase>);
    const local = {...before,feedback:{...before.feedback,teacherMessage:'다른 기기에서 직접 쓴 메모'}};
    const result = await api.saveCaseRecord(local,() => true,before);
    expect(versions).toEqual([before.updatedAt,otherDeviceStamp]);
    expect(writes).toHaveLength(1);
    expect(writes[0].feedback_state).toMatchObject({teacherMessage:local.feedback.teacherMessage, result:SAMPLE_CASE_DATA.feedback, appliedAiJobs:[job.id]});
    expect(result.updatedAt).toBe(afterSaveStamp);
  });

  it('requires a fresh revision comparison if a remote teacher edits the item or adds practice while the confirmation is open', async () => {
    const c = createBlankCase(SAMPLE_CASE_DATA.unitId);
    c.reflect.items = structuredClone(SAMPLE_CASE_DATA.reconstructed);
    const first = c.reflect.items[0];
    const owner = crypto.randomUUID();
    const job: AiJobSummary = {
      ...caseAiTarget(c,'reflect','revise-item',first.id),
      id:'revision-job',status:'completed',read:false,applied:false,createdAt:1,
    };
    const detail = {job,result:{item:{...first,prompt:'수정안의 발문'}}};
    const row = {
      id:c.id,title:c.title,student_label:c.studentLabel,teacher_id:owner,unit_id:c.unitId,
      created_at:c.createdAt, updated_at:c.updatedAt, scan_state:c.scan,express_state:c.express,feedback_state:c.feedback,
      reflect_state:structuredClone(c.reflect), case_followups:[],
    };
    let writes = 0;
    const sb = {from:() => {
      let patch: Partial<typeof row> | undefined;
      const where = new Map<string,string>();
      return {
        select() { return this; },
        eq(field:string,value:string) { where.set(field,value); return this; },
        update(value:Partial<typeof row>) { patch = value; return this; },
        async maybeSingle() {
          expect(where.get('teacher_id')).toBe(owner);
          expect(where.get('id')).toBe(c.id);
          if (!patch) return {data:structuredClone(row),error:null};
          expect(where.get('updated_at')).toBe(row.updated_at);
          writes++;
          Object.assign(row,patch,{updated_at:'2026-12-11T02:00:00Z'});
          return {data:{updated_at:row.updated_at},error:null};
        },
      };
    }};
    vi.spyOn(auth,'getSupabase').mockReturnValue(sb as unknown as ReturnType<typeof auth.getSupabase>);
    const opened = api.decodeCaseRow(row);
    const originalKey = revisionReviewKey(opened,first.id);
    row.reflect_state.items[0].prompt = '다른 기기에서 편집한 현재 발문';
    expect((await applyJobToSavedCase(detail,owner,undefined,originalKey)).state).toBe('changed');
    const textReviewed = api.decodeCaseRow(structuredClone(row));
    row.reflect_state.items[0].attempt = {...first.attempt, value:'다른 기기의 새 풀이'} as typeof first.attempt;
    expect((await applyJobToSavedCase(detail,owner,undefined,revisionReviewKey(textReviewed,first.id))).state).toBe('changed');
    expect(writes).toBe(0);
    const consent = revisionReviewKey(api.decodeCaseRow(row),first.id);
    expect((await applyJobToSavedCase(detail,owner,undefined,consent)).state).toBe('applied');
    expect(writes).toBe(1);
    expect(row.reflect_state.items[0]).toMatchObject({id:first.id,prompt:'수정안의 발문'});
    expect(hasAppliedAiJob(api.decodeCaseRow(row),job)).toBe(true);
    // A lost acknowledgement can be retried after the student has already begun solving the replacement.
    row.reflect_state.items[0].attempt = {...first.attempt, value:'교체 후 새 답'} as typeof first.attempt;
    expect((await applyJobToSavedCase(detail,owner,undefined,consent)).state).toBe('applied');
    expect(writes).toBe(1);
    expect(row.reflect_state.items[0].attempt?.value).toBe('교체 후 새 답');
  });

  it('does not restore the local student cache when a save finishes after sign-out', async () => {
    const {before} = feedback();
    const store = {getItem:vi.fn(),setItem:vi.fn()};
    vi.stubGlobal('localStorage',store);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const sb = {
      auth:{getSession:async () => ({data:{session:{user:{id:crypto.randomUUID()}}}})},
      from:() => ({upsert:() => ({select:() => ({single:async () => {
        entered.resolve(); await release.promise; return {data:{id:before.id},error:null};
      }})})}),
    };
    vi.spyOn(auth,'getSupabase').mockReturnValue(sb as unknown as ReturnType<typeof auth.getSupabase>);
    try {
      let loggedIn = true;
      const pending = api.saveCaseRecord(before,() => loggedIn);
      await entered.promise;
      loggedIn = false;
      release.resolve();
      await pending;
      expect(store.setItem).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

});
