/**
 * P4B-06 (META-38, META-66): AbortSignal.timeout 이 없는 브라우저(Safari 15, Chrome 102 이하)에서도 교사 목록이 열리고
 * 학생의 예비 저장이 나가며, 시간 제한도 똑같이 지켜져야 한다.
 */
import { document, tick } from './helpers/dom.ts';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountTeacherApp, TEACHER, type TeacherApp } from './helpers/teacherApp.tsx';
import { installLiveWire } from './helpers/liveWire.ts';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import { useLiveSolution, type LiveSolutionApi } from '../src/lib/live/useLiveSolution.ts';

const ID = '33333333-3333-4333-8333-000000000001';
const CASES = 'baeum_receipt_cases_v1';
const stamp = '2026-12-20T00:00:00.123456+00:00';
const kept = JSON.stringify([{ ...createBlankCase('m1_int'), id: ID, title: '기기에 남은 사례', createdAt: stamp, updatedAt: stamp }]);

let app: TeacherApp | undefined;
const native = AbortSignal.timeout;
afterEach(() => {
  AbortSignal.timeout = native;
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AbortSignal.timeout 이 없는 브라우저 (P4B-06)', { timeout: 20_000 }, () => {
  // Only here: the pad test below runs the room in this process too, and a server always has it.
  beforeEach(() => {
    (AbortSignal as { timeout?: unknown }).timeout = undefined;
  });

  it('교사 사례 목록이 열린다', async () => {
    const row = { ...createBlankCase('m1_int'), id: ID, teacher_id: TEACHER, title: '서버 사례', created_at: stamp, updated_at: stamp, case_followups: [], archived: false };
    app = await mountTeacherApp({ cases: [{ ...row, id: ID.replace(/1$/, '2') }], device: { [CASES]: kept, baeum_receipt_cache_owner_v1: TEACHER } });
    const { loadCases } = await import('../src/lib/api.ts');
    expect((await loadCases()).map((c) => c.title)).toContain('서버 사례');
  });

  it('학생의 예비 저장이 나가고, 답이 없으면 같은 시간 뒤에 끊는다', async () => {
    const { exchangeStudentLive } = await import('../src/lib/liveApi.ts');
    const sent = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ replies: [{ t: 'pong', serverNow: 1 }] }));
    expect(await exchangeStudentLive('ABC234', [])).toEqual([{ t: 'pong', serverNow: 1 }]);
    expect(sent).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      sent.mockImplementation((_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))));
      let ended = false;
      const pending = exchangeStudentLive('ABC234', []).catch((err: { status?: number }) => {
        ended = true;
        return err.status;
      });
      await vi.advanceTimersByTimeAsync(19_900);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(await pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Array.at 이 없는 브라우저 (P4B-06)', { timeout: 20_000 }, () => {
  it('학생이 답을 쓰고 제출할 수 있다', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }));
    const wire = await installLiveWire({
      receiptId: '11111111-1111-4111-8111-111111111111',
      teacherId: '22222222-2222-4222-8222-222222222222',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      memoEnabled: true,
      revealAnswers: false,
      items: ['problem'],
      answerKey: null,
    });
    let live!: LiveSolutionApi;
    function Page() {
      live = useLiveSolution({ mode: 'student', token: 'ABC234', wsUrl: 'wss://room.test/live', enabled: true });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    flushSync(() => root.render(<Page />));
    const until = async (cond: () => boolean) => {
      for (const end = Date.now() + 3_000; !cond() && Date.now() < end; ) await tick(5);
    };
    await until(() => live.state !== null);
    const at = Array.prototype.at;
    try {
      (Array.prototype as { at?: unknown }).at = undefined;
      live.setAnswer('problem', { text: '4' });
      live.setAnswer('problem', { text: '42' });
      live.submit('problem');
    } finally {
      Array.prototype.at = at;
    }
    await until(() => (wire.note('problem')?.submitCount ?? 0) > 0);
    expect(wire.note('problem')).toMatchObject({ answer: { text: '42' }, submitCount: 1 });
    flushSync(() => root.unmount());
  });
});
