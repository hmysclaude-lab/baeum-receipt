/** META-67: 문항이 20개를 넘으면 가장 오래된 것을, 거기 쓴 필기와 함께 말없이 지웠다. 앱 전체를 띄우고 실제 단추를 누른다. */
import './helpers/dom.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { mountTeacherApp, TEACHER, type TeacherApp } from './helpers/teacherApp.tsx';
import { SAMPLE_CASE_DATA } from '../src/lib/offlineHsteps.ts';

const CASE = '33333333-3333-4333-8333-333333333333';
let app: TeacherApp;
afterEach(() => {
  app.unmount();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const items = Array.from({ length: 20 }, (_, i) => ({ ...SAMPLE_CASE_DATA.reconstructed[0], id: `item-${i}`, title: `문항 ${i}` }));

it('20개가 찬 사례에서 만들기를 누르면, 아무것도 지우지 않고 할 일을 알린다', { timeout: 20_000 }, async () => {
  app = await mountTeacherApp({
    cases: [{
      id: CASE, teacher_id: TEACHER, title: '꽉 찬 사례', student_label: '3번', school_level: 'middle', unit_id: 'm1_int', current_stage: 'reflect', evidence_version: 1,
      standard_ids: [], type_refs: [], stale_stages: [], source_confirmed: true,
      scan_state: { problem: '1+1', photoId: null, result: null, selectedIds: [], marks: {}, customQuestions: [], basicMode: false },
      express_state: { problem: '', memo: '', photoId: null, result: null, ocrConfirmed: false },
      feedback_state: { result: null }, reflect_state: { items, originalProblem: '1+1', batchCount: 1, difficulty: 'same', selectedItemId: 'item-0' }, case_followups: [], archived: false,
      created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z',
    }],
  });
  await app.press(/^기록/);
  await app.until(() => (app.host.textContent ?? '').includes('꽉 찬 사례'));
  await app.press(/이어서 보기/);
  await app.until(() => (app.host.textContent ?? '').includes('동형문항'));
  const saved = () => (app.cases[0].reflect_state as { items: Array<{ id: string }> }).items.map((it) => it.id);
  for (const button of [/새 문항 직접 저작/, /AI 동형문항 만들기/]) {
    app.toasts.length = 0;
    await app.press(button);
    await app.until(() => app.toasts.length > 0);
    expect(app.toasts[0]).toContain('문항을 20개까지 둘 수 있습니다');
  }
  expect(saved()).toEqual(items.map((it) => it.id));
});
