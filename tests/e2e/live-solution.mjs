import assert from 'node:assert/strict';

const item = '[data-live-item="reconstructed"]';
const canvasSelector = item + ' canvas.atx-pad-canvas';

async function gesture(page, from, to) {
  const canvas = page.locator(canvasSelector);
  await canvas.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
  const box = await canvas.boundingBox();
  const xy = ([x, y]) => [box.x + box.width * x, box.y + box.height * y];
  const [x, y] = xy(from);
  assert.ok(await canvas.evaluate((el, p) => document.elementFromPoint(p.x, p.y) === el, { x, y }), 'Canvas point is obscured');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(...xy(to), { steps: 6 });
  const start = performance.now();
  await page.mouse.up();
  return start;
}

// Inspect ink on the rendered peer canvas. Grid lines are much lighter than pen strokes.
async function ink(page, y, color, present = true, timeout = 6000) {
  const handle = await page.waitForFunction(({ selector, y, color, present }) => {
    const canvas = document.querySelector(selector);
    if (!canvas) return false;
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(Math.floor(canvas.width / 2) - 4, Math.floor(canvas.height * y) - 4, 9, 9).data;
    let found = false;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (color === 'student') found ||= Math.max(r, g, b) < 145;
      if (color === 'teacher') found ||= r > g + 65 && r > b + 65;
      if (color === 'replay-student') found ||= b > r + 65 && b > g + 35;
    }
    return found === present;
  }, { selector: canvasSelector, y, color, present }, { polling: 16, timeout });
  await handle.dispose();
}

async function tool(page, name) {
  const button = page.locator(item).getByRole('button', { name: new RegExp('^' + name + ' -') });
  if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  // A second click closes the settings popover while keeping this tool selected.
  if (await button.getAttribute('aria-expanded') === 'true') await button.click();
}

async function noOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 1, 'Horizontal document overflow: ' + overflow + ' px');
}

async function live(page) {
  await page.locator('[data-live-status="live"]').waitFor();
}

async function installNetworkControls(student) {
  // Break only this test student's native receipt socket; HTTP still goes to the real Worker.
  await student.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    const links = new Set();
    window.__liveE2EFault = { block: false, disconnect() { for (const ws of links) ws.close(); } };
    window.WebSocket = class extends NativeSocket {
      constructor(url, protocols) {
        const tracked = new URL(url, location.href).pathname.match(/^\/api\/public\/receipts\/[^/]+\/live$/);
        if (tracked && window.__liveE2EFault.block) throw new DOMException('Test socket unavailable', 'NetworkError');
        super(url, protocols);
        if (tracked) {
          links.add(this);
          this.addEventListener('close', () => links.delete(this), { once: true });
        }
      }
    };
  });
}

async function selectReveal(teacher) {
  await teacher.getByRole('switch', { name: '학생에게 정답 공개' }).click();
}

async function checkReplay(teacher) {
  await teacher.getByRole('radio', { name: '풀이 리플레이' }).click();
  const replay = teacher.locator('[data-replay-item="reconstructed"]');
  const range = replay.getByRole('slider');
  await range.waitFor();
  const marks = await replay.locator('.live-replay-mark').evaluateAll(els =>
    els.map(el => ({ type: el.className, at: parseFloat(el.style.left) / 100 })));
  assert.match(marks[0].type, /is-student/);
  assert.match(marks[1].type, /is-teacher/);
  const erased = marks.find(mark => mark.type.includes('is-erase'));
  assert.ok(erased && erased.at > marks[1].at, 'No erase after the two add events');
  const duration = Number(await range.getAttribute('max'));
  await range.fill(String(Math.round(duration * (marks[0].at + marks[1].at) / 2)));
  await ink(teacher, .41, 'replay-student');
  await ink(teacher, .67, 'teacher', false);
  await range.fill(String(Math.round(duration * (marks[1].at + marks[2].at) / 2)));
  await ink(teacher, .67, 'teacher');
  await range.fill(String(duration));
  await ink(teacher, .41, 'replay-student', false);
  await ink(teacher, .54, 'replay-student', false);
  await ink(teacher, .67, 'teacher');
  await noOverflow(teacher);
  await teacher.getByRole('radio', { name: '실시간 동시필기' }).click();
}

export async function runLiveChecks({ student, teacher, studentPath, receipt, label }) {
  for (const page of [student, teacher]) page.setDefaultTimeout(12000);
  const errors = [];
  for (const page of [student, teacher]) page.on('pageerror', err => errors.push(err.name + ': ' + err.message));
  await installNetworkControls(student);
  await Promise.all([student.goto(studentPath), teacher.goto('/')]);
  await teacher.locator('[data-nav="submissions"]').click();
  const row = teacher.locator('[data-receipt-id="' + receipt.id + '"]');
  assert.ok((await row.innerText()).includes(label));
  await row.getByRole('button', { name: '학생 풀이 보기' }).click();
  await Promise.all([live(student), live(teacher)]);
  await student.getByText('선생님이 함께 보고 있어요').waitFor();
  await teacher.locator('[data-student-online="true"]').waitFor();
  assert.equal(await student.locator('section[data-live-item]').count(), 2);
  await Promise.all([noOverflow(student), noOverflow(teacher)]);
  const pad = student.locator(item);
  const staffPad = teacher.locator(item);

  const problem = student.locator('[data-live-item="problem"]');
  await problem.getByRole('textbox').fill('3');
  await problem.getByRole('button', { name: '제출', exact: true }).click();
  const teacherProblem = teacher.locator('[data-live-item="problem"]');
  await teacherProblem.locator('.teacher-answer-val').getByText('3', { exact: true }).waitFor();
  await teacherProblem.getByText(/제출 1회/).first().waitFor();
  assert.equal(await pad.locator('.live-result-card').count(), 0);

  const s0 = await gesture(student, [.39, .41], [.62, .41]);
  await ink(teacher, .41, 'student');
  const sLatency = Math.ceil(performance.now() - s0);
  const t0 = await gesture(teacher, [.39, .67], [.62, .67]);
  await ink(student, .67, 'teacher');
  const tLatency = Math.ceil(performance.now() - t0);
  await pad.locator('.atx-pad-remote-tag').filter({hasText:'선생님'}).first().waitFor();
  console.log(`Peer canvas latency: student→teacher ${sLatency} ms, teacher→student ${tLatency} ms`);
  assert.ok(sLatency <= 1000 && tLatency <= 1000, 'Peer ink exceeded 1 second');

  await tool(student, '지우개');
  await gesture(student, [.46, .67], [.58, .67]);
  await tool(teacher, '선택');
  await gesture(teacher, [.50, .41], [.50, .54]);
  await ink(student, .54, 'student');
  await ink(student, .41, 'student', false);
  await ink(student, .67, 'teacher');
  await tool(teacher, '지우개');
  await gesture(teacher, [.47, .54], [.53, .54]);
  await ink(student, .54, 'student', false);
  await student.reload();
  await live(student);
  await ink(student, .67, 'teacher');
  await ink(student, .54, 'student', false);
  console.log('Editing permissions, move/erase, and reload persistence verified');

  await pad.locator('[data-choice-id="A"]').click();
  await pad.getByRole('button', { name: '제출', exact: true }).click();
  await staffPad.getByText('✕ 오답', { exact: true }).waitFor();
  assert.equal(await pad.locator('.live-result-card').count(), 0);
  await selectReveal(teacher);
  await pad.locator('.live-result-card .live-grade-pill.is-wrong').waitFor();
  assert.match(await pad.locator('.live-result-expected').innerText(), /4/);
  await pad.locator('[data-choice-id="B"]').click();
  await pad.getByRole('button', { name: /다시 제출/ }).click();
  await staffPad.getByText('○ 정답', { exact: true }).waitFor();
  await staffPad.getByText(/제출 2회/).first().waitFor();
  await pad.locator('.live-grade-pill.is-correct').waitFor();
  await selectReveal(teacher);
  await pad.locator('.live-result-card').waitFor({state:'detached'});
  console.log('Submission, resubmission, server grading, and reveal switch verified');

  await checkReplay(teacher);
  await live(teacher);
  console.log('Replay order, author colors, and erased stroke verified');

  await student.context().setOffline(true);
  try {
    await student.evaluate(() => { window.__liveE2EFault.block = true; window.__liveE2EFault.disconnect(); });
    await student.locator('[data-live-status="reconnecting"]').waitFor();
    await gesture(student, [.39, .32], [.62, .32]);
  } finally {
    await student.context().setOffline(false);
    await student.evaluate(() => { window.__liveE2EFault.block = false; });
  }
  await live(student);
  await ink(teacher, .32, 'student');
  await student.reload();
  await live(student);
  await ink(student, .32, 'student');

  await student.evaluate(() => { window.__liveE2EFault.block = true; window.__liveE2EFault.disconnect(); });
  await student.locator('[data-live-status="fallback"]').waitFor({timeout:22000});
  const postDone = student.waitForResponse(res => new URL(res.url()).pathname.endsWith('/live') &&
    res.request().method() === 'POST' && res.ok() && res.request().postData()?.includes('"op"'));
  await gesture(student, [.39, .78], [.62, .78]);
  await postDone;
  await ink(teacher, .78, 'student');
  await student.reload();
  await live(student);
  await ink(student, .78, 'student');
  console.log('Offline queued ink and HTTP fallback ink persisted after reconnect');

  await pad.getByRole('button', { name: /종이 추가/ }).click();
  await staffPad.getByText('종이 2쪽').waitFor();
  const full = pad.getByRole('button', { name: '전체 화면', exact: true });
  if (!await full.isVisible()) await pad.getByRole('button', { name: '필기 설정 열기' }).click();
  await full.click();
  await pad.locator('.atx-pad[data-fullscreen]').waitFor();
  const exit = pad.getByRole('button', { name: '전체 화면 끝내기' });
  if (!await exit.isVisible()) await pad.getByRole('button', { name: '필기 설정 열기' }).click();
  await exit.click();
  await pad.locator('.atx-pad[data-fullscreen]').waitFor({state:'detached'});
  await noOverflow(student);
  await teacher.getByRole('button', {name:'돌아가기', exact:true}).click();
  await row.getByText(/제출 2회/).first().waitFor();
  await noOverflow(teacher);
  assert.deepEqual(errors, []);
  console.log('Paper extension, fullscreen, inbox count, page errors and overflow verified');
}
