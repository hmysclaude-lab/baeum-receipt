/** META-40(화면): 사례 삭제는 서버 경로로 하고, 지우지 못한 사례는 목록에 남겨 다시 지울 수 있게 한다. */
import { document } from './helpers/dom.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountTeacherApp, TEACHER, type TeacherApp } from './helpers/teacherApp.tsx';

const CASE = '33333333-3333-4333-8333-333333333333';
const row = () => ({
  id: CASE,
  teacher_id: TEACHER,
  title: '지울 사례',
  student_label: '3번',
  school_level: 'middle',
  current_stage: 'scan',
  scan_state: { problem: '1+1', photoId: null, result: null, selectedIds: [], marks: {}, customQuestions: [], basicMode: false },
  express_state: { problem: '', memo: '', photoId: null, result: null },
  feedback_state: {},
  reflect_state: { items: [] },
  case_followups: [],
  created_at: '2026-12-20T00:00:00Z',
  updated_at: '2026-12-20T00:00:00Z',
});

let app: TeacherApp;
afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function pressDelete() {
  vi.stubGlobal('confirm', () => true);
  Object.assign(globalThis.window, { confirm: () => true });
  await app.press(/^기록 · 검토큐|^기록/);
  await app.until(() => (document.body.textContent ?? '').includes('지울 사례'));
  await app.press(/사례 삭제/);
}
const listed = () => (app.host.textContent ?? '').includes('지울 사례');

describe('사례 삭제 (META-40)', { timeout: 20_000 }, () => {
  it('서버 경로로 지우고, DB 를 직접 지우지 않는다', async () => {
    app = await mountTeacherApp({
      cases: [row()],
      respond: ({ method, path }) => {
        if (method !== 'DELETE' || !path.startsWith('/api/cases/')) return undefined;
        app.cases = [];
        return Response.json({ ok: true });
      },
    });
    await pressDelete();
    await app.until(() => app.toasts.includes('사례를 삭제했습니다.'));
    expect(app.toasts.at(-1)).toBe('사례를 삭제했습니다.');
    expect(app.requests).toContain(`DELETE /api/cases/${CASE}`);
    expect(app.requests.filter((r) => r.startsWith('DELETE /rest/v1/cases'))).toEqual([]);
    expect(listed()).toBe(false);
  });

  it('지우지 못하면 서버가 말한 까닭을 알리고 사례를 목록에 남긴다', async () => {
    const why = '학생 풀이 기록을 지우지 못해 사례를 남겨 두었습니다. 학생 링크는 닫았습니다. 잠시 뒤 다시 삭제해 주세요.';
    app = await mountTeacherApp({
      cases: [row()],
      respond: ({ method, path }) => (method === 'DELETE' && path.startsWith('/api/cases/') ? Response.json({ error: why }, { status: 503 }) : undefined),
    });
    await pressDelete();
    await app.until(() => app.toasts.includes(why));
    expect(app.toasts.at(-1)).toBe(why);
    expect(listed()).toBe(true);
    expect(app.cases).toHaveLength(1);
  });

  it('새 화면 + 이 경로가 없는 옛 서버: 지금처럼 DB 에서 지운다', async () => {
    app = await mountTeacherApp({
      cases: [row()],
      respond: ({ method, path }) =>
        method === 'DELETE' && path.startsWith('/api/cases/') ? Response.json({ error: 'API 경로를 찾을 수 없습니다.' }, { status: 404 }) : undefined,
    });
    await pressDelete();
    await app.until(() => app.toasts.includes('사례를 삭제했습니다.'));
    expect(app.cases).toEqual([]);
    expect(listed()).toBe(false);
  });
});
