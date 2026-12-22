import { describe, expect, it } from 'vitest';
import { aiSourceKey, applyRecoveredAiJob, caseAiTarget, reflectItemsFull } from '../src/lib/aiJobApply.ts';
import { createBlankCase, SAMPLE_CASE_DATA } from '../src/lib/offlineHsteps.ts';
import type { AiJobKind, AiJobSummary } from '../src/lib/aiJobsTypes.ts';
import type { HStepsStage, StudentCase } from '../src/types/domain.ts';

function sample() {
  const c = createBlankCase(SAMPLE_CASE_DATA.unitId);
  c.scan.problem = SAMPLE_CASE_DATA.problem;
  c.reflect.items = structuredClone(SAMPLE_CASE_DATA.reconstructed);
  return c;
}

function job(c: StudentCase, stage: HStepsStage, kind: AiJobKind, targetId?: string): AiJobSummary {
  return { ...caseAiTarget(c, stage, kind, targetId), id: 'test-job', status: 'completed',
    createdAt: 1, read: false, applied: false };
}

describe('applying a recovered AI result in its case', () => {
  it('restores S and E diagnosis and the feedback, keeping unrelated teacher work', () => {
    const c = sample();
    c.feedback.teacherMessage = '다음 시간에 확인';
    c.staleStages = ['feedback'];
    const s = applyRecoveredAiJob(c, job(c,'scan','scan'), {result: SAMPLE_CASE_DATA.scan});
    expect(s.scan.selectedIds).toEqual(SAMPLE_CASE_DATA.scan.questions.map(q => q.id));
    const e = applyRecoveredAiJob(s, job(s,'express','express','fixed-transcript'), {result: SAMPLE_CASE_DATA.express});
    expect(e.express.selectedIds).toEqual(SAMPLE_CASE_DATA.express.questions.slice(0,3).map(q => q.id));
    expect(e.sourceConfirmed).toBe(true);
    const f = applyRecoveredAiJob(e, job(e,'feedback','feedback'), {result: SAMPLE_CASE_DATA.feedback});
    expect(f.feedback).toEqual({teacherMessage:'다음 시간에 확인',result:SAMPLE_CASE_DATA.feedback});
    expect(f.staleStages).not.toContain('feedback');
    expect(c.scan.result).toBeNull();
  });

  it.each(['scan','express'] as const)('adds a simpler question only under its original %s question', (stage) => {
    const c = sample();
    c[stage].result = structuredClone(SAMPLE_CASE_DATA[stage]);
    const parent = c[stage].result!.questions[0];
    const question = {...parent, id: 'simple-question', parentQuestionId: parent.id};
    const task = job(c,stage,'simpler-question',parent.id);
    const result = {question};
    const next = applyRecoveredAiJob(c,task,result);
    expect(next[stage].result!.questions[1]).toEqual(question);
    expect(applyRecoveredAiJob(next,task,result)).toBe(next);
    expect(applyRecoveredAiJob(c,{...task,targetId:'removed'},result)).toBe(c);
    expect(applyRecoveredAiJob(c,{...task,caseId:'another-case'},result)).toBe(c);
  });

  it.each(['reconstruct','batch'] as const)('a %s result that takes the list past 20 drops none of the items that are there (META-67)', (kind) => {
    const c = sample();
    const made = (n: number, name: string) => Array.from({length:n}, (_, i) => ({...structuredClone(SAMPLE_CASE_DATA.reconstructed[0]), id: `${name}-${i}`}));
    c.reflect.items = made(18,'old');
    const next = applyRecoveredAiJob(c, job(c,'reflect',kind), {original: c.scan.problem, items: made(4,'new'), slots: []});
    expect(next.reflect.items).toHaveLength(22);
    expect(next.reflect.items.slice(-18).map((it) => it.id)).toEqual(c.reflect.items.map((it) => it.id));
  });

  it('says before making more that a full list has no room, and how many to delete (META-67)', () => {
    expect(reflectItemsFull(16,4)).toBeNull();
    expect(reflectItemsFull(18,4)).toBe('한 사례에는 문항을 20개까지 둘 수 있습니다. 지금 18개가 있으니, 필요 없는 문항을 2개 지운 뒤 다시 만들어 주세요.');
    expect(reflectItemsFull(22,1)).toContain('3개 지운 뒤');
  });

  it.each(['reconstruct','batch'] as const)('merges %s items once and preserves the existing pad', (kind) => {
    const c = sample();
    const earlier = c.reflect.items[0];
    c.reflect.selectedItemId = earlier.id;
    const task = job(c,'reflect',kind);
    const item = {...earlier,id:'generated-item',prompt:'새로 만든 문제'};
    const result = {original:'원본',items:[item]};
    const next = applyRecoveredAiJob(c,task,result);
    expect(next.reflect.items[0].prompt).toBe(item.prompt);
    expect(next.reflect.items[1]).toBe(earlier);
    expect(next.reflect.selectedItemId).toBe(kind === 'batch' ? earlier.id : item.id);
    expect(applyRecoveredAiJob(next,task,result)).toBe(next);
  });

  it('keeps an unchecked revision as a draft and leaves an unsuccessful redraw recoverable', () => {
    const c = sample();
    const item = c.reflect.items[0];
    const revision = {...item,prompt:'수정 초안'};
    expect(applyRecoveredAiJob(c,job(c,'reflect','revise-item',item.id),{item:revision})).toBe(c);
    const next = applyRecoveredAiJob(c,job(c,'reflect','redraw-figure',item.id),{figure:null, note:'도형의 조건 부족'});
    expect(next.reflect.items[0].figureRepair?.errors).toContain('도형의 조건 부족');
    expect(applyRecoveredAiJob(c,job(c,'reflect','redraw-figure','removed'),{figure:null})).toBe(c);
  });

  it('matches the uploaded photo while still detecting other edits that occur during upload', () => {
    const original = sample();
    original.express.photoId = 'previous-photo';
    const target = caseAiTarget(original, 'express', 'express');
    const key = target.sourceKeyForPhoto('express', 'new-upload');
    const uploaded = { ...original, express: { ...original.express, photoId: 'new-upload' } };
    expect(key).toBe(aiSourceKey(uploaded, 'express', 'express'));
    expect(key).not.toBe(aiSourceKey({ ...uploaded, express: { ...uploaded.express, memo: '새로 편집' } }, 'express', 'express'));
    expect(key).not.toBe(aiSourceKey({ ...uploaded, express: { ...uploaded.express, photoId: 'replacement' } }, 'express', 'express'));
  });

  it('recognizes the same source after database key reordering or navigation, and detects a handwritten edit', () => {
    const c = sample();
    const item = c.reflect.items[0];
    const original = aiSourceKey(c,'reflect','revise-item',item.id);
    c.currentStage = 'express';
    c.reflect.items[0] = Object.fromEntries(Object.entries(item).reverse()) as typeof item;
    expect(aiSourceKey(c,'reflect','revise-item',item.id)).toBe(original);
    c.reflect.items[0] = {...item,prompt:'교사가 새로 적은 발문'};
    expect(aiSourceKey(c,'reflect','revise-item',item.id)).not.toBe(original);
  });
});
