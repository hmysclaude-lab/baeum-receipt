import { describe, expect, it } from 'vitest';
import { AiJobYield, ApiHttpError, executeAiJob, reconstructedItemRows, type AiJobInputs, type AiTransport } from '../src/lib/aiJobExecute.ts';
import type { VariantDifficulty } from '../src/types/domain.ts';

const meta = { tier: 1, provider: 'vertex', model: 'fixture' } as const;
const slot = (difficulty: VariantDifficulty): AiJobInputs['reconstruct'] => ({
  unitLabel: '수학', originalProblem: '2+2', count: 1, difficulty, existingSummaries: ['기존 문제'],
});
const batch = { slots: [slot('numbers'), slot('same'), slot('similar'), slot('harder')] };
const answer = (name: string) => ({ meta, result: { original: '2+2', items: [{ title: name, prompt: name + '의 답은?' }] } });
const transport = (handler: (path: string, body: Record<string, unknown>) => unknown): AiTransport =>
  async <T>(path: string, init: RequestInit) => await handler(path, JSON.parse(String(init.body))) as T;

describe('background AI execution', () => {
  it('keeps partial batches, sends earlier successful summaries and stops charging after a key error', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const run = transport((_, body) => {
      calls.push(body);
      if (body.difficulty === 'same') throw new ApiHttpError('생성 오류', 502);
      if (body.difficulty === 'similar') throw new ApiHttpError('키가 필요합니다', 402);
      return answer('숫자 문제');
    });
    const result = await executeAiJob('batch', batch, run);
    expect(result.slots.map((s) => s.state)).toEqual(['done', 'failed', 'failed', 'waiting']);
    expect(result.slots[0].createdItemId).toBe(result.items[0].id);
    expect(calls.map((c) => c.existingSummaries)).toEqual([
      ['기존 문제'], ['기존 문제', '숫자 문제: 숫자 문제의 답은?'], ['기존 문제', '숫자 문제: 숫자 문제의 답은?'],
    ]);
    expect(result.items).toHaveLength(1);
    const [row] = reconstructedItemRows(result.items, 'teacher-1', { caseId: 'case-1' });
    expect(row).toMatchObject({ case_id: 'case-1', teacher_id: 'teacher-1', id: result.items[0].id, model_used: 'fixture' });
  });

  it('finishes the current slot and leaves later slots resumable on explicit stop', async () => {
    const result = await executeAiJob('batch', batch, transport(() => answer('문항')), {
      beforeBatchSlot: async (index) => index < 2,
    });
    expect(result.slots.map((s) => s.state)).toEqual(['done', 'done', 'waiting', 'waiting']);
    expect(result.items).toHaveLength(2);
  });

  it('rethrows a provider error if the batch produced nothing', async () => {
    const cause = new ApiHttpError('키가 필요합니다', 402);
    await expect(executeAiJob('batch', batch, transport(() => { throw cause; }))).rejects.toBe(cause);
  });

  it('can resume at a figure-repair checkpoint without recording a failed or incomplete result', async () => {
    const yielded = new AiJobYield();
    const paths: string[] = [];
    const run = transport((path) => {
      paths.push(path);
      if (path === '/api/ai/redraw-figure') throw yielded;
      return { meta, result: { items: [{ prompt: '삼각형 넓이는?', figureRepair: { errors: ['누락'] } }] } };
    });
    await expect(executeAiJob('batch', batch, run)).rejects.toBe(yielded);
    expect(paths).toEqual(['/api/ai/reconstruct', '/api/ai/redraw-figure']);
  });
});
