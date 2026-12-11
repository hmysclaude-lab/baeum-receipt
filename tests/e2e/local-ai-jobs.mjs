import assert from 'node:assert/strict';
import * as h from './local-helpers.mjs';
import { testAiBatchRecovery } from './ai-batch-scenario.mjs';
import { startAiFixture } from './local-ai-provider.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, ok, label) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const result = await read();
    if (ok(result)) return result;
    await pause(150);
  }
  throw new Error(label);
}
const provider = await startAiFixture();
let permit;
let index = 0;
provider.on('/api/ai/scan', async () => {
  const n = ++index;
  await new Promise((resolve) => {
    permit = resolve;
  });
  return {
    result: { problemSummary: `복구용 합성 결과 ${n}`, questions: [{ text: `합성 질문 ${n}`, answer: '5' }] },
    meta: { tier: 1, provider: 'anthropic', model: 'local-fixture' },
  };
});
let stack;
let browser;
const readJobs = async (session) => {
  const res = await fetch(stack.origin + '/api/ai/jobs', {
    headers: { Authorization: 'Bearer ' + session.access_token },
  });
  assert.equal(res.status, 200);
  return (await res.json()).jobs;
};
async function openRecord(page, record) {
  await page.locator(h.SELECTORS.nav('cases')).first().click();
  await page
    .locator(h.SELECTORS.caseRecord)
    .filter({ hasText: record.title })
    .getByRole('button', { name: '이어서 보기' })
    .click();
}
try {
  stack = await h.startStack({ aiFixtureUrl: provider.url });
  browser = await h.launchBrowser();
  const a = h.seedCase(stack, { title: 'AI 복구 합성 사례 A', stage: 'scan', studentLabel: 'A' });
  const b = h.seedCase(stack, { title: 'AI 복구 합성 사례 B', stage: 'scan', studentLabel: 'B' });
  const row = (id) => stack.supabase.rows('cases', (r) => r.id === id)[0];
  const first = await h.signInTeacher(stack, browser, { outside: 'block' });
  await h.openTeacherApp(stack, first);
  await openRecord(first.page, a);
  await first.page.getByRole('button', { name: '선수 질문 만들기 (AI)' }).click();
  await until(
    () => index,
    (n) => n === 1,
    'first job never reached provider',
  );
  await openRecord(first.page, b);
  assert.equal(await first.page.locator('#globalStudentLabel').inputValue(), 'B');
  await first.context.close();
  permit();
  const [one] = await until(
    () => readJobs(first.session),
    (js) => js.length === 1 && js[0].status === 'completed',
    'server did not complete after browser closed',
  );
  assert.equal(row(b.id).scan_state.result, null);
  console.log(
    'PASS teacher moved to another case and closed browser before the provider replied; server completed offline',
  );

  const other = await h.signInTeacher(stack, browser, { user: 'master', outside: 'block' });
  assert.deepEqual(await readJobs(other.session), []);
  const isolated = await fetch(stack.origin + '/api/ai/jobs/' + one.id, {
    headers: { Authorization: 'Bearer ' + other.session.access_token },
  });
  assert.equal(isolated.status, 404);
  await other.context.close();
  const again = await h.signInTeacher(stack, browser, { viewport: h.VIEWPORTS.phone, outside: 'block' });
  await h.openTeacherApp(stack, again);
  const page = again.page;
  const bell = page.getByRole('button', { name: /^AI 알림/ });
  await page.getByRole('button', { name: /AI 알림, 읽지 않은 결과 1개/ }).waitFor();
  await bell.click();
  await page.getByRole('button', { name: /선수 진단 질문.*완료/ }).click();
  await page.getByRole('region', { name: 'AI 작업 결과' }).getByText('복구용 합성 결과 1').waitFor();
  await until(
    () => readJobs(again.session),
    (js) => js[0].applied && js[0].read,
    'automatic application on reopening the original stage failed',
  );
  assert.equal(row(a.id).scan_state.result.problemSummary, '복구용 합성 결과 1');
  assert.equal(row(b.id).scan_state.result, null);
  assert.equal(index, 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.keyboard.press('Escape');
  console.log(
    'PASS a fresh mobile login restored the unread notification and applied it exactly once to A; another teacher could not retrieve it',
  );

  await page.getByRole('button', { name: '선수 질문 만들기 (AI)' }).click();
  await until(
    () => index,
    (n) => n === 2,
    'second job never reached provider',
  );
  await page.locator('.editable-math-field').first().getByRole('button').click();
  const input = page.locator('.editable-math-field textarea').first();
  await input.fill('교사가 직접 고친 새 문제');
  await input.press('Control+Enter');
  await until(
    () => row(a.id).scan_state.problem,
    (v) => v === '교사가 직접 고친 새 문제',
    'source edit not saved',
  );
  permit();
  await until(
    () => readJobs(again.session),
    (js) => js.length === 2 && js.every((j) => j.status === 'completed'),
    'second job did not complete',
  );
  await page.getByRole('button', { name: /AI 알림, 읽지 않은 결과 1개/ }).waitFor();
  await bell.click();
  const entries = page
    .getByRole('region', { name: '최근 AI 작업' })
    .getByRole('button', { name: /선수 진단 질문.*완료/ });
  assert.equal(await entries.count(), 2);
  await entries.filter({ hasText: '안 읽음' }).click();
  await page.getByText('요청한 뒤 원본이 바뀌었습니다.', { exact: false }).waitFor();
  assert.equal(row(a.id).scan_state.result.problemSummary, '복구용 합성 결과 1');
  await page.getByRole('button', { name: '현재 사례에 적용' }).click();
  await until(
    () => row(a.id).scan_state.result.problemSummary,
    (v) => v === '복구용 합성 결과 2',
    'explicit application failed',
  );
  assert.equal(row(a.id).scan_state.problem, '교사가 직접 고친 새 문제');
  assert.equal(index, 2);
  assert.deepEqual(h.supabaseCoRequests(stack), []);
  console.log(
    'PASS two results accumulated; the changed source remained untouched until explicit confirmation; zero production DB requests',
  );
  await testAiBatchRecovery(stack, browser, provider);
  assert.deepEqual(h.supabaseCoRequests(stack), []);
  console.log('AI JOB BROWSER CHECKS PASSED');
} finally {
  permit?.();
  await browser?.close();
  await stack?.stop();
  await provider.close();
}
