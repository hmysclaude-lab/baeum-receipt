import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import * as h from './local-helpers.mjs';

async function until(read, accept, label) {
  const deadline = Date.now() + 30_000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error(label);
}

/** Exercise the four-slot R workflow with a new teacher who has no live session as the Worker completes it. */
export async function testAiBatchRecovery(stack, browser, provider) {
  const email = `batch-${randomUUID()}@local.test`;
  const owner = stack.supabase.addUser({ email, name: '묶음 복구 교사', role: 'teacher' });
  const coreProblem = '연필 다섯 자루에 두 자루를 더하면 모두 몇 자루입니까?';
  const record = h.seedCase(stack, {
    teacher: email, title: '난이도별 묶음 복구', studentLabel: '합성 묶음', coreProblem, items: [],
  });
  const savedItems = () => stack.supabase.rows('cases', row => row.id === record.id)[0].reflect_state.items;
  const path = '/api/ai/reconstruct';
  const requests = [];
  const difficulties = ['numbers', 'same', 'similar', 'harder'];
  const title = i => `연필 묶음 ${i + 1}`;
  const prompt = i => `연필 ${i + 5}자루에 두 자루를 더하면 모두 몇 자루입니까?`;
  let release;
  const firstReply = new Promise(resolve => { release = resolve; });
  provider.on(path, async body => {
    const i = requests.length;
    requests.push(body);
    if (i === 0) await firstReply;
    return {
      result: {
        original: coreProblem,
        items: [{
          title: title(i), prompt: prompt(i), difficulty: body.difficulty, responseKind: 'math-input',
          answer: { canonical: String(i + 7), acceptable: [] }, explanation: '두 자루를 더합니다.',
        }],
      },
      meta: { tier: 1, provider: 'anthropic', model: 'local-batch-fixture' },
    };
  });

  let first;
  let fresh;
  try {
    first = await h.signInTeacher(stack, browser, { user: email, label: 'batch-origin', outside: 'block' });
    await h.openTeacherApp(stack, first);
    await first.page.locator(h.SELECTORS.nav('cases')).first().click();
    await first.page.locator(h.SELECTORS.caseRecord).filter({ hasText: record.title })
      .getByRole('button', { name: '이어서 보기' }).click();
    await first.page.getByRole('button', { name: '배치 미리 만들기 (4종)' }).click();
    await until(() => requests.length, count => count === 1, 'First batch slot never reached the provider');
    await first.context.close();
    stack.supabase.auth.signOut(first.session.access_token);
    assert.equal(stack.supabase.auth.resolveAccessToken(first.session.access_token).user, undefined);
    release();

    const history = await until(
      () => stack.supabase.rows('reconstructed_items', row => row.teacher_id === owner.id && row.case_id === record.id),
      rows => rows.length === 4,
      'The server did not finish all four slots while the teacher was signed out',
    );
    const ids = Object.fromEntries(history.map(row => [row.item_payload.difficulty, row.id]));
    assert.equal(new Set(Object.values(ids)).size, 4);
    assert.deepEqual(requests.map(body => body.difficulty), difficulties);
    for (const [i, body] of requests.entries()) {
      assert.equal(body.count, 1);
      assert.deepEqual(body.existingSummaries, difficulties.slice(0, i).map((_, j) => `${title(j)}: ${prompt(j)}`));
    }
    assert.deepEqual(savedItems(), []);
    console.log('PASS four R items completed in order while the original browser was closed and its session revoked');

    fresh = await h.signInTeacher(stack, browser, {
      user: email, label: 'batch-fresh-mobile', viewport: h.VIEWPORTS.phone, outside: 'block',
    });
    assert.notEqual(fresh.session.access_token, first.session.access_token);
    await h.openTeacherApp(stack, fresh);
    const page = fresh.page;
    await page.getByRole('button', { name: 'AI 알림, 읽지 않은 결과 1개' }).click();
    await page.getByRole('region', { name: '최근 AI 작업' }).getByRole('button', { name: /난이도별 문항 묶음.*완료.*안 읽음/ }).click();
    const detail = page.getByRole('region', { name: 'AI 작업 결과' });
    for (const [i] of difficulties.entries()) {
      const item = detail.getByRole('article').filter({ has: page.getByRole('heading', { name: title(i), exact: true }) });
      await item.getByText(prompt(i), { exact: true }).waitFor();
    }
    const applied = await until(savedItems, items => items.length === 4, 'Opening the notification did not restore four case items');
    for (const item of applied) assert.equal(item.id, ids[item.difficulty]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.keyboard.press('Escape');

    const list = page.getByRole('group', { name: '생성된 동형문항 목록' });
    assert.equal(await list.getByRole('button').count(), 4);
    for (const [i] of difficulties.entries()) {
      await list.getByRole('button', { name: new RegExp(title(i)) }).click();
      await page.locator(h.SELECTORS.variantCard).getByText(title(i), { exact: true }).waitFor();
      const stem = page.locator(h.SELECTORS.variantCard).locator('[data-sheet-part="stem"]');
      await stem.waitFor();
      assert.ok((await stem.textContent()).replace(/\s/g, '').includes(prompt(i).replace(/\s/g, '')));
    }

    await page.getByRole('button', { name: 'AI 알림', exact: true }).click();
    const entry = page.getByRole('region', { name: '최근 AI 작업' }).getByRole('button', { name: /난이도별 문항 묶음.*완료/ });
    await entry.click();
    await detail.getByRole('heading', { name: title(3), exact: true }).waitFor();
    assert.equal(await detail.getByRole('article').count(), 4);
    assert.deepEqual(savedItems().map(item => item.id), applied.map(item => item.id));
    assert.equal(requests.length, 4);
    assert.deepEqual(h.supabaseCoRequests(stack), []);
    console.log('PASS fresh mobile login showed one unread batch alert, restored all four original items, and reopened them without another provider call');
  } finally {
    release();
    await fresh?.context.close();
    await first?.context.close();
    provider.off(path);
  }
}
