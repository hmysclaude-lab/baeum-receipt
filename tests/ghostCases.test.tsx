/**
 * META-38: 다른 기기에서 지운 학생 사례가 이 기기에서 되살아나면 안 된다. 다만 한 번도 올리지 못한 사례는 이 기기에만
 * 있으므로 계속 남아야 한다.
 */
import { document } from './helpers/dom.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountTeacherApp, TEACHER, type TeacherApp } from './helpers/teacherApp.tsx';
import { createBlankCase } from '../src/lib/offlineHsteps.ts';
import type { StudentCase } from '../src/types/domain.ts';

const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const CASES = 'baeum_receipt_cases_v1';
const OWNER = 'baeum_receipt_cache_owner_v1';

/** 이 기기의 사본. DB 가 준 시각은 `+00:00` 으로 끝나고, 화면이 만든 시각은 `Z` 로 끝난다. */
function copy(n: number, title: string, at: 'server' | 'device'): StudentCase {
  const stamp = at === 'server' ? '2026-12-20T00:00:00.123456+00:00' : '2026-12-20T00:00:00.123Z';
  return { ...createBlankCase('m1_int'), id: id(n), title, createdAt: stamp, updatedAt: stamp };
}
const row = (n: number, title: string, over: Record<string, unknown> = {}) => ({
  id: id(n), teacher_id: TEACHER, title, student_label: '', school_level: 'middle', unit_id: 'm1_int', current_stage: 'scan', evidence_version: 1,
  standard_ids: [], type_refs: [], stale_stages: [], source_confirmed: false,
  scan_state: createBlankCase().scan, express_state: createBlankCase().express, feedback_state: createBlankCase().feedback, reflect_state: createBlankCase().reflect,
  case_followups: [], archived: false, created_at: '2026-12-20T00:00:00.123456+00:00', updated_at: '2026-12-20T00:00:00.123456+00:00', ...over,
});
const device = (...cases: StudentCase[]) => ({ [CASES]: JSON.stringify(cases), [OWNER]: TEACHER });

let app: TeacherApp;
afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function list(): Promise<string> {
  await app.press(/^기록/);
  await app.until(() => false, 150);
  return document.body.textContent ?? '';
}
const onDevice = () => (JSON.parse(window.localStorage.getItem(CASES) ?? '[]') as StudentCase[]).map((c) => c.id);

describe('다른 기기에서 지운 사례 (META-38)', { timeout: 20_000 }, () => {
  it('목록에 다시 나타나지 않고, 이 기기의 사본도 없앤다', async () => {
    app = await mountTeacherApp({ cases: [row(2, '남은 사례')], device: device(copy(1, '지운 사례', 'server'), copy(2, '남은 사례', 'server')) });
    const text = await list();
    expect(text).toContain('남은 사례');
    expect(text).not.toContain('지운 사례');
    expect(onDevice()).toEqual([id(2)]);
    expect(app.cases.map((r) => r.id)).toEqual([id(2)]);
  });

  it('한 번도 올리지 못한 사례는 계속 보인다', async () => {
    app = await mountTeacherApp({ cases: [], device: device(copy(3, '못 올린 사례', 'device')) });
    expect(await list()).toContain('못 올린 사례');
    expect(onDevice()).toEqual([id(3)]);
  });

  it('이 기기에서 올린 뒤 다른 기기에서 지워도 되살아나지 않는다', async () => {
    app = await mountTeacherApp({ cases: [], device: device(copy(4, '올릴 사례', 'device')) });
    await list();
    const { saveCaseRecord, loadCases } = await import('../src/lib/api.ts');
    // The stand-in server answers with `Z` times, so only the device's own note says that it was saved.
    await saveCaseRecord(copy(4, '올릴 사례', 'device'));
    expect(app.cases.map((r) => r.id)).toEqual([id(4)]);
    expect((await loadCases()).map((c) => c.id)).toEqual([id(4)]);
    app.cases = [];
    expect(await loadCases()).toEqual([]);
    expect(onDevice()).toEqual([]);
  });

  it('최근 100개에 들지 않는 오래된 사례는 지운 것으로 보지 않는다', async () => {
    const many = Array.from({ length: 100 }, (_, i) => row(100 + i, `최근 ${i}`));
    app = await mountTeacherApp({ cases: [...many, row(5, '오래된 사례')], device: device(copy(5, '오래된 사례', 'server')) });
    await list();
    expect(onDevice()).toEqual([id(5)]);
    const { loadCases } = await import('../src/lib/api.ts');
    expect((await loadCases()).some((c) => c.id === id(5))).toBe(true);
  });

  it('지웠는지 서버에 물을 수 없으면 사본을 지우지 않는다', async () => {
    app = await mountTeacherApp({
      cases: [],
      device: device(copy(6, '확인 못 한 사례', 'server')),
      respond: ({ url }) => (url.includes('/rest/v1/cases') && url.includes('id=in.') ? Response.json({ message: 'x' }, { status: 503 }) : undefined),
    });
    await list();
    await app.until(() => (document.body.textContent ?? '').includes('확인 못 한 사례'), 5_000);
    expect(document.body.textContent).toContain('확인 못 한 사례');
    expect(onDevice()).toEqual([id(6)]);
  });
});
