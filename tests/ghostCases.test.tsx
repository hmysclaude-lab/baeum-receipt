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
    // The stand-in server's `created_at` ends in `Z`, so only the device's own note says that it was saved.
    await saveCaseRecord(copy(4, '올릴 사례', 'device'));
    expect(app.cases.map((r) => r.id)).toEqual([id(4)]);
    expect((await loadCases()).map((c) => c.id)).toEqual([id(4)]);
    app.cases = [];
    expect(await loadCases()).toEqual([]);
    expect(onDevice()).toEqual([]);
  });

  it('서버에 없어도 이 기기에서 고치고 아직 올리지 못한 사례는 남기고 알린다 (P4B-05)', async () => {
    const edited = { ...copy(7, '더 고친 사례', 'server'), updatedAt: '2026-12-22T05:00:00.000Z' };
    app = await mountTeacherApp({ cases: [row(2, '남은 사례')], device: device(edited, copy(1, '고치지 않은 사본', 'server')) });
    await app.until(() => app.toasts.length > 0);
    expect(app.toasts).toContain('다른 기기에서 지운 사례 1건에 아직 올리지 못한 수정이 있어 이 기기에 남겨 두었습니다. 필요 없으면 목록에서 삭제해 주세요.');
    const text = await list();
    expect(text).toContain('더 고친 사례');
    expect(text).not.toContain('고치지 않은 사본');
    expect(onDevice()).toEqual([id(7)]);
    // Kept on this device only: it goes to the server again when the teacher edits it, not by itself.
    expect(app.cases.map((r) => r.id)).toEqual([id(2)]);
  });

  it('올린 뒤에 고친 것이 저장되지 못했으면, 그 사이 다른 기기에서 지워도 남긴다 (P4B-05)', async () => {
    let down = false;
    app = await mountTeacherApp({
      cases: [row(2, '남은 사례')],
      device: device(copy(8, '올릴 사례', 'device')),
      respond: ({ method, path }) => (down && path === '/rest/v1/cases' && method !== 'GET' ? Response.json({ message: 'down' }, { status: 503 }) : undefined),
    });
    await list();
    const { saveCaseRecord, loadCases } = await import('../src/lib/api.ts');
    const saved = await saveCaseRecord(copy(8, '올린 사례', 'device'));
    down = true;
    await expect(saveCaseRecord({ ...saved, title: '올리지 못한 수정' }, () => true, saved)).rejects.toThrow();
    app.cases = app.cases.filter((r) => r.id !== id(8)); // deleted on another device
    const notices: string[] = [];
    const after = await loadCases(undefined, (text) => notices.push(text));
    expect(after.find((c) => c.id === id(8))?.title).toBe('올리지 못한 수정');
    expect(onDevice()).toContain(id(8));
    expect(notices).toHaveLength(1);
  });

  it('서버가 사례를 하나도 모른다고 하면 여러 사본을 지우지 않고 알린다 (P4B-05)', async () => {
    app = await mountTeacherApp({ cases: [], device: device(copy(10, '사본 하나', 'server'), copy(11, '사본 둘', 'server')) });
    await app.until(() => app.toasts.length > 0);
    expect(app.toasts).toContain('서버에서 사례를 찾지 못해 이 기기에 있던 사례 2건을 그대로 두었습니다. 다른 기기에서 지운 것이면 목록에서 삭제해 주세요.');
    expect(await list()).toContain('사본 둘');
    expect(onDevice()).toEqual([id(10), id(11)]);
  });

  it('목록이 비어 있지 않아도 한꺼번에 여러 건이 없어졌으면 지우지 않고 알린다 (P4B-05)', async () => {
    const copies = [12, 13, 14].map((n) => copy(n, `백업 뒤에 만든 사례 ${n}`, 'server'));
    app = await mountTeacherApp({ cases: [row(2, '남은 사례')], device: device(...copies) });
    await app.until(() => app.toasts.length > 0);
    expect(app.toasts.some((t) => t.includes('사례 3건을 그대로 두었습니다'))).toBe(true);
    expect(onDevice()).toEqual([id(12), id(13), id(14)]);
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
