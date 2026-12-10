/**
 * Helpers for browser checks against the local stack (scripts/local-stack): start and stop it, sign a teacher
 * in, seed a case, issue a receipt, open the student's pad and the teacher's live view, draw at paper
 * coordinates, read ink off a canvas, take screenshots, seed a pad with old ink.
 *
 * Nothing here talks to production. Every browser context made here counts requests to hosts ending in
 * supabase.co and aborts them before they leave the machine; `supabaseCoRequests()` adds the counts up.
 * tests/e2e/local-live.mjs is the worked example.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { startStack as startLocalStack } from '../../scripts/local-stack/stack.mjs';
import { caseRow, inkStroke, variantAnswerKey, variantItem, variantSnapshot } from '../../scripts/local-stack/fixtures.mjs';

export { caseRow, inkStroke, variantAnswerKey, variantItem, variantSnapshot };

/** Paper units of a pad (src/lib/live/protocol.ts): x 0..1000, y 0..600 per page, pages stacked downward. */
export const PAPER = Object.freeze({ width: 1000, pageHeight: 600 });

export const VIEWPORTS = Object.freeze({
  phone: Object.freeze({ width: 390, height: 844 }),
  tablet: Object.freeze({ width: 820, height: 1180 }),
  desktop: Object.freeze({ width: 1440, height: 900 }),
});

/** Where the scenario looks in the page. One place to change when the pad's markup changes. */
export const SELECTORS = Object.freeze({
  nav: (id) => `[data-nav="${id}"]`,
  caseRecord: '.case-record',
  reflectStage: 'button[data-stage="reflect"]',
  variantCard: '.variant-card',
  receiptDialog: '[role="dialog"][aria-labelledby="receipt-modal-title"]',
  inboxRow: (receiptId) => `[data-receipt-id="${receiptId}"]`,
  padSection: (item) => `[data-live-item="${item}"]`,
  padCanvas: (item) => `[data-live-item="${item}"] canvas.atx-pad-canvas`,
  liveStatus: (status) => `[data-live-status="${status}"]`,
  choice: (id) => `[data-choice-id="${id}"]`,
});

const TIMEOUT = 15_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ stack */

/**
 * Starts the stack (see scripts/local-stack/stack.mjs for the options) and adds a folder for screenshots.
 * Always pair it with `stack.stop()` in a `finally`.
 */
export async function startStack(options = {}) {
  const stack = await startLocalStack(options);
  stack.shotsDir = path.join(stack.runDir, 'shots');
  fs.rmSync(stack.shotsDir, { recursive: true, force: true });
  fs.mkdirSync(stack.shotsDir, { recursive: true });
  stack.contexts = [];
  return stack;
}

export async function stopStack(stack) {
  await stack?.stop();
}

/* ------------------------------------------------------------------ browser */

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [process.env.PLAYWRIGHT_PATH, 'playwright', '/opt/homebrew/lib/node_modules/playwright'].filter(Boolean);
  for (const name of candidates) {
    try {
      return require(name);
    } catch {
      // try the next place
    }
  }
  throw new Error('Playwright was not found (looked for "playwright" and /opt/homebrew/lib/node_modules/playwright; set PLAYWRIGHT_PATH to point at it).');
}

/** Headless Chrome (the installed browser, channel "chrome"). */
export async function launchBrowser({ headless = true, channel = 'chrome' } = {}) {
  return loadPlaywright().chromium.launch({ channel, headless });
}

const isSupabaseCo = (host) => host === 'supabase.co' || host.endsWith('.supabase.co');
const isLocalHost = (host) => host === '127.0.0.1' || host === 'localhost';

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Records what a context does on the network and in the page: requests (and WebSockets) to hosts ending in
 * supabase.co, other hosts outside this machine, uncaught page errors, console errors and dialogs.
 *
 * A request to a supabase.co host is counted and then aborted, so even a wrong build could not reach a real
 * project. Other outside hosts (the page's web font comes from cdn.jsdelivr.net) are counted and, with
 * `outside: 'block'`, kept on this machine too: a stylesheet is answered with an empty one, anything else is
 * aborted. Dialogs are accepted and listed (an unexpected confirm would otherwise silently stop a flow).
 */
export async function watchNetwork(context, label, { outside = 'allow' } = {}) {
  const watch = { label, supabaseCo: [], external: {}, pageErrors: [], consoleErrors: [], dialogs: [] };
  const note = (url) => {
    const host = hostOf(url);
    if (!host || isLocalHost(host)) return;
    if (isSupabaseCo(host)) watch.supabaseCo.push(url.slice(0, 200));
    else watch.external[host] = (watch.external[host] || 0) + 1;
  };
  context.on('request', (request) => note(request.url()));
  context.on('page', (page) => {
    page.on('websocket', (socket) => note(socket.url()));
    page.on('pageerror', (error) => watch.pageErrors.push(`${label}: ${error?.name || 'Error'}: ${error?.message || error}`));
    page.on('console', (message) => {
      if (message.type() === 'error') watch.consoleErrors.push(`${label}: ${message.text().slice(0, 300)}`);
    });
    page.on('dialog', (dialog) => {
      watch.dialogs.push(`${label}: ${dialog.type()}: ${dialog.message().slice(0, 300)}`);
      dialog.accept().catch(() => {});
    });
  });
  const leaves = (url) => /^(https?|wss?):$/.test(url.protocol) && !isLocalHost(url.hostname.toLowerCase());
  const stopped = (url) => leaves(url) && (outside === 'block' || isSupabaseCo(url.hostname.toLowerCase()));
  await context.route(stopped, (route) => {
    const request = route.request();
    if (!isSupabaseCo(hostOf(request.url())) && request.resourceType() === 'stylesheet') {
      return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    }
    return route.abort('blockedbyclient');
  });
  if (typeof context.routeWebSocket === 'function') {
    // A socket stopped here never connects, so the page's 'websocket' event does not report it: count it here.
    await context.routeWebSocket(stopped, (socket) => {
      note(socket.url());
      socket.close({ code: 1008, reason: 'kept on this machine by the local stack' });
    });
  }
  return watch;
}

async function newContext(stack, browser, label, { viewport, storageState, outside, ...rest }) {
  const context = await browser.newContext({ viewport, locale: 'ko-KR', timezoneId: 'Asia/Seoul', storageState, ...rest });
  context.setDefaultTimeout(TIMEOUT);
  const net = await watchNetwork(context, label, { outside });
  stack.contexts.push({ label, context, net });
  const page = await context.newPage();
  return { context, page, net, label };
}

/** Requests to hosts ending in supabase.co, over every context made for this stack. */
export function supabaseCoRequests(stack) {
  return stack.contexts.flatMap((entry) => entry.net.supabaseCo);
}

/** Uncaught page errors over every context made for this stack. */
export function pageErrors(stack) {
  return stack.contexts.flatMap((entry) => entry.net.pageErrors);
}

/**
 * A signed-in teacher: a browser context whose storage already holds a session the pretend Auth accepts (the
 * same entry supabase-js writes after 「Google 로그인」). `user`: 'teacher' (approved), 'master', 'pending',
 * or an e-mail added with `stack.supabase.addUser`.
 */
export async function signInTeacher(stack, browser, { user = 'teacher', viewport = VIEWPORTS.desktop, label = 'teacher', ...contextOptions } = {}) {
  const record = stack.users[user] ?? stack.supabase.auth.findUser(user);
  if (!record) throw new Error(`signInTeacher: no such practice account: ${user}`);
  const session = stack.supabase.auth.createSession(record.id);
  // supabase-js names its storage entry after the first label of the project host.
  const storageKey = `sb-${new URL(stack.supabaseUrl).hostname.split('.')[0]}-auth-token`;
  const storageState = { cookies: [], origins: [{ origin: stack.origin, localStorage: [{ name: storageKey, value: JSON.stringify(session) }] }] };
  const made = await newContext(stack, browser, label, { viewport, storageState, ...contextOptions });
  return { ...made, session, user: record };
}

/** A student: a fresh context with no session at all (default: phone, 390×844). */
export async function newStudentContext(stack, browser, { viewport = VIEWPORTS.phone, label = 'student', ...contextOptions } = {}) {
  return newContext(stack, browser, label, { viewport, ...contextOptions });
}

/* ------------------------------------------------------------------ seeding */

/**
 * Puts a saved case into the pretend database for a teacher: opened at R with one finished 5-choice variant
 * item that has a figure (pass `items` for others). Returns `{ id, title, studentLabel, items, row }`.
 */
export function seedCase(stack, { teacher = 'teacher', ...options } = {}) {
  const owner = stack.users[teacher] ?? stack.supabase.auth.findUser(teacher);
  if (!owner) throw new Error(`seedCase: no such practice account: ${teacher}`);
  const [row] = stack.supabase.seed('cases', caseRow({ teacherId: owner.id, ...options }));
  return { id: row.id, title: row.title, studentLabel: row.student_label, items: row.reflect_state.items, row };
}

/* ------------------------------------------------------------------ teacher screens */

/**
 * Opens the app as the signed-in account and waits until the server has answered for it and its cases are
 * loaded. An approved account (teacher, master) is accepted (`/api/ai/status` 200). For one that is not
 * (`'pending'`), pass `approved: false`: it waits for the refusal and the access state instead.
 */
export async function openTeacherApp(stack, teacher, { approved = true } = {}) {
  const { page } = teacher;
  const answered = (pathname, status) => page.waitForResponse((res) => new URL(res.url()).pathname === pathname && res.status() === status, { timeout: TIMEOUT });
  const casesLoaded = page.waitForResponse((res) => res.url().startsWith(`${stack.supabaseUrl}/rest/v1/cases`) && res.request().method() === 'GET' && res.ok(), {
    timeout: TIMEOUT,
  });
  const account = approved ? [answered('/api/ai/status', 200)] : [answered('/api/ai/status', 401), answered('/api/access/status', 200)];
  // One await for all of them: a failed navigation must not leave the others to reject on their own later.
  await Promise.all([page.goto(`${stack.origin}/`), casesLoaded, ...account]);
  if (approved) await page.locator(SELECTORS.nav('submissions')).first().waitFor();
}

/** 사례 tab → the seeded case → 「이어서 보기」 → its R stage with the variant item on screen. */
export async function openCase(page, seeded) {
  await page.locator(SELECTORS.nav('cases')).first().click();
  const record = page.locator(SELECTORS.caseRecord).filter({ hasText: seeded.title }).first();
  await record.waitFor();
  await record.getByRole('button', { name: '이어서 보기' }).click();
  await page.locator(SELECTORS.reflectStage).first().waitFor();
  await page.locator(SELECTORS.variantCard).first().waitFor();
}

/**
 * Issues the receipt of the variant item on screen the way a teacher does: 「이 문항으로 영수증 발급」, then
 * 「QR·학생 링크 발급」 (the pad switch is on by default; `revealAnswers: true` also turns on 「학생에게 정답
 * 바로 공개」). Returns `{ id, shareToken, shareUrl, row }`; the issuing window stays open.
 */
export async function issueReceipt(stack, page, { revealAnswers = false } = {}) {
  await page.locator(SELECTORS.variantCard).getByRole('button', { name: /이 문항으로 영수증 발급/ }).click();
  const dialog = page.locator(SELECTORS.receiptDialog);
  await dialog.waitFor();
  if (revealAnswers) await dialog.getByRole('switch', { name: '학생에게 정답 바로 공개' }).click();
  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === '/api/receipts' && res.request().method() === 'POST', { timeout: TIMEOUT }),
    dialog.getByRole('button', { name: 'QR·학생 링크 발급' }).click(),
  ]);
  if (!response.ok()) throw new Error(`issuing answered ${response.status()}: ${(await response.text()).slice(0, 200)}`);
  const body = await response.json();
  const link = dialog.getByRole('link', { name: '학생 화면' });
  await link.waitFor();
  const shareUrl = await link.getAttribute('href');
  if (shareUrl !== body.shareUrl) throw new Error(`the 「학생 화면」 link (${shareUrl}) is not the issued address (${body.shareUrl})`);
  if (!shareUrl.startsWith(`${stack.origin}/`)) throw new Error(`the student link is not on the local stack: ${shareUrl}`);
  const [row] = stack.supabase.rows('receipts', (r) => r.id === body.id);
  if (!row) throw new Error('the issued receipt is not in the pretend database');
  return { id: body.id, shareToken: body.shareToken, shareUrl, row };
}

/** Closes the issuing window (「닫기」). */
export async function closeReceiptDialog(page) {
  const dialog = page.locator(SELECTORS.receiptDialog);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'detached' });
}

/**
 * Opens the teacher's live view of a receipt and waits until it is connected to the room. With the issuing
 * window still open it presses its 「학생 풀이 보기」; otherwise it goes through 제출함 and the receipt's row.
 */
export async function openTeacherLive(page, receipt) {
  const dialog = page.locator(SELECTORS.receiptDialog);
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', { name: '학생 풀이 보기' }).click();
  } else {
    await page.locator(SELECTORS.nav('submissions')).first().click();
    const row = page.locator(SELECTORS.inboxRow(receipt.id)).first();
    await row.waitFor();
    await row.getByRole('button', { name: '학생 풀이 보기' }).first().click();
  }
  await page.locator(SELECTORS.liveStatus('live')).first().waitFor();
}

/** Leaves the teacher's live view (「돌아가기」), back to where it was opened from. */
export async function closeTeacherLive(page) {
  await page.getByRole('button', { name: '돌아가기', exact: true }).click();
  await page.locator(SELECTORS.liveStatus('live')).first().waitFor({ state: 'detached' });
}

/* ------------------------------------------------------------------ student screens */

/** Opens the student link and waits until the pad is on screen and connected. */
export async function openStudentReceipt(page, shareUrl, { item = 'reconstructed' } = {}) {
  await page.goto(shareUrl);
  await page.locator(SELECTORS.padSection(item)).first().waitFor();
  await page.locator(SELECTORS.liveStatus('live')).first().waitFor();
  await page.locator(SELECTORS.padCanvas(item)).first().waitFor();
}

/* ------------------------------------------------------------------ the pad */

/**
 * The pad canvas of an item, scrolled so that the paper point (fx, fy as fractions of the whole paper) sits in
 * the middle of the viewport, and its box in viewport coordinates.
 */
async function canvasBox(page, item, fx = 0.5, fy = 0.5) {
  const canvas = page.locator(SELECTORS.padCanvas(item)).first();
  await canvas.waitFor();
  const zoom = await canvas.getAttribute('data-zoom');
  if (zoom && Number(zoom) !== 100) throw new Error(`the pad is zoomed to ${zoom}% (paper coordinates assume 100%)`);
  await canvas.evaluate(
    (el, at) => {
      const rect = el.getBoundingClientRect();
      let dy = rect.top + at.fy * rect.height - window.innerHeight / 2;
      // Every scrolling box around the pad takes what it can of the distance; the window takes the rest.
      for (let node = el.parentElement; node && node !== document.documentElement && Math.abs(dy) > 1; node = node.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) {
          const before = node.scrollTop;
          node.scrollTo({ top: before + dy, behavior: 'instant' });
          dy -= node.scrollTop - before;
        }
      }
      window.scrollBy({ top: dy, behavior: 'instant' });
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    { fx, fy },
  );
  const box = await canvas.boundingBox();
  if (!box || box.width < 10 || box.height < 10) throw new Error('the pad canvas is not visible');
  return { canvas, box };
}

/** Scrolls a pad so that a paper point ([x, y] in paper units) is in the middle of the screen, e.g. before a screenshot. */
export async function showPaper(page, { item = 'reconstructed', point = [PAPER.width / 2, PAPER.pageHeight / 2], pages = 1 } = {}) {
  await canvasBox(page, item, point[0] / PAPER.width, point[1] / (PAPER.pageHeight * pages));
}

/**
 * Draws one stroke with the mouse, using the tool selected in the pad (the pen at first), through points given
 * in paper units ([x, y], x 0..1000, y 0..600 per page). The pad must be at 100% zoom; `pages` is how many
 * pages the paper has now (default 1). The stroke is scrolled into the middle of the screen first, and every
 * point must be free: a toolbar or the answer bar on top of the paper there is reported, not drawn through.
 */
export async function drawStroke(page, { item = 'reconstructed', points, pages = 1, steps = 6 }) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('drawStroke: at least two points');
  const height = PAPER.pageHeight * pages;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const centre = [(Math.min(...xs) + Math.max(...xs)) / 2 / PAPER.width, (Math.min(...ys) + Math.max(...ys)) / 2 / height];
  const { canvas, box } = await canvasBox(page, item, centre[0], centre[1]);
  const toClient = ([x, y]) => ({ x: box.x + (x / PAPER.width) * box.width, y: box.y + (y / height) * box.height });
  const path = points.map(toClient);
  const covered = await canvas.evaluate((el, pts) => {
    for (let i = 0; i < pts.length; i += 1) {
      const top = document.elementFromPoint(pts[i].x, pts[i].y);
      if (top !== el) return { index: i, by: top ? `${top.tagName.toLowerCase()}${top.className && typeof top.className === 'string' ? `.${top.className.trim().split(/\s+/).join('.')}` : ''}` : 'outside the window' };
    }
    return null;
  }, path);
  if (covered) throw new Error(`the paper is covered at point (${points[covered.index].join(', ')}): ${covered.by} is on top of the canvas there`);
  await page.mouse.move(path[0].x, path[0].y);
  await page.mouse.down();
  for (const next of path.slice(1)) await page.mouse.move(next.x, next.y, { steps });
  await page.mouse.up();
}

/**
 * Counts ink-like pixels of a pad canvas inside a paper rectangle [x0, y0, x1, y1]: `dark` (pen on paper),
 * `red` (the teacher's default pen) and `blue`. Grid lines and paper are lighter than any of them.
 */
export async function inkAt(page, { item = 'reconstructed', rect, pages = 1 }) {
  const selector = SELECTORS.padCanvas(item);
  return page.evaluate(
    ({ selector, rect, pages, paper }) => {
      const canvas = document.querySelector(selector);
      if (!canvas) return null;
      const sx = canvas.width / paper.width;
      const sy = canvas.height / (paper.pageHeight * pages);
      const x = Math.max(0, Math.floor(rect[0] * sx));
      const y = Math.max(0, Math.floor(rect[1] * sy));
      const w = Math.max(1, Math.min(canvas.width - x, Math.ceil((rect[2] - rect[0]) * sx)));
      const h = Math.max(1, Math.min(canvas.height - y, Math.ceil((rect[3] - rect[1]) * sy)));
      const data = canvas.getContext('2d').getImageData(x, y, w, h).data;
      const count = { dark: 0, red: 0, blue: 0, total: w * h };
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
        if (a < 128) continue;
        if (Math.max(r, g, b) < 145) count.dark += 1;
        else if (r > g + 65 && r > b + 65) count.red += 1;
        else if (b > r + 65 && b > g + 35) count.blue += 1;
      }
      return count;
    },
    { selector, rect, pages, paper: PAPER },
  );
}

/**
 * Waits until a paper rectangle of a pad canvas holds at least `min` more pixels of `color` ('dark' | 'red' |
 * 'blue') than `baseline` (an earlier `inkAt` of the same rectangle; default: none). Returns the last count.
 */
export async function waitForInk(page, { item = 'reconstructed', rect, pages = 1, color = 'dark', min = 20, baseline = null, timeout = TIMEOUT }) {
  const floor = (baseline?.[color] ?? 0) + min;
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await inkAt(page, { item, rect, pages });
    if (last && last[color] >= floor) return last;
    await sleep(80);
  }
  throw new Error(`no ${color} ink appeared in paper rectangle [${rect.join(', ')}] within ${timeout / 1000} s (last count: ${JSON.stringify(last)}, needed ${floor})`);
}

/** The student picks ①~⑤ by the choice's id ('1'…'5' for the seeded item). */
export async function pickChoice(page, { item = 'reconstructed', choiceId }) {
  await page.locator(SELECTORS.padSection(item)).locator(SELECTORS.choice(choiceId)).first().click();
}

/** The student presses 「제출」 (or 「다시 제출」). */
export async function submitAnswer(page, { item = 'reconstructed' } = {}) {
  await page.locator(SELECTORS.padSection(item)).getByRole('button', { name: /^(제출|다시 제출)/ }).first().click();
}

/* ------------------------------------------------------------------ without a browser */

async function teacherApi(stack, session, apiPath, init = {}) {
  const res = await fetch(`${stack.origin}${apiPath}`, {
    ...init,
    headers: { Authorization: `Bearer ${session.access_token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${apiPath} answered ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

/**
 * Issues a receipt through the Worker's API, as the teacher's browser would for a variant item, without opening
 * the app. `caseId: null` (default) makes it a receipt of its own (its room is created on first open).
 */
export async function issueReceiptByApi(stack, session, { item = variantItem(), caseId = null, memoEnabled = true, revealAnswers = false, studentLabel = '7번' } = {}) {
  const snapshot = variantSnapshot(item, { studentLabel });
  const body = await teacherApi(stack, session, '/api/receipts', {
    method: 'POST',
    body: JSON.stringify({ caseId, stage: 'reflect', studentLabel, unitLabel: snapshot.unitLabel, snapshot, memoEnabled, revealAnswers, answerKey: memoEnabled ? variantAnswerKey(item) : null }),
  });
  const [row] = stack.supabase.rows('receipts', (r) => r.id === body.id);
  return { id: body.id, shareToken: body.shareToken, shareUrl: body.shareUrl, row };
}

/** The teacher's view of a receipt's room: `{ items, state, log }` (state.items[slot].strokes, answer, …). */
export function readWorkspace(stack, session, receiptId) {
  return teacherApi(stack, session, `/api/receipts/${receiptId}/live/workspace`);
}

/** What a student's browser is given for a link: `{ snapshot, live, … }`. */
export async function readPublicReceipt(stack, shareToken) {
  const res = await fetch(`${stack.origin}/api/public/receipts/${encodeURIComponent(shareToken)}`);
  if (!res.ok) throw new Error(`public receipt answered ${res.status}`);
  return res.json();
}

/**
 * Seeds a pad with old ink: strokes (see `inkStroke`) written straight into the saved copy of the solution, as
 * if drawn on an earlier day by the student or the teacher. The room takes them over the first time it meets
 * the receipt, so call this before anyone opens the receipt, and for a receipt issued without a case
 * (`issueReceiptByApi` default): a case receipt already joined its room when it was issued. Returns the
 * workspace, after checking that the room now holds exactly these strokes.
 */
export async function seedOldInk(stack, session, { receipt, item = 'reconstructed', strokes, pages = 1 }) {
  stack.supabase.seed('receipt_solutions', {
    receipt_id: receipt.id,
    teacher_id: receipt.row.teacher_id,
    item_key: item,
    strokes,
    pages,
    stroke_count: strokes.length,
    last_student_at: new Date(Math.max(...strokes.map((s) => s.t1))).toISOString(),
  });
  const workspace = await readWorkspace(stack, session, receipt.id);
  const held = workspace.state.items[item]?.strokes ?? [];
  const same = held.length === strokes.length && strokes.every((s) => held.some((h) => h.id === s.id && h.author === s.author));
  if (!same) {
    throw new Error(`the room did not take the seeded ink (it holds ${held.length} strokes): seed before the receipt is opened, on a receipt issued without a case`);
  }
  return workspace;
}

/* ------------------------------------------------------------------ evidence */

/** Saves a screenshot under the stack's run directory and returns its path. */
export async function shot(stack, page, name, { fullPage = false } = {}) {
  const file = path.join(stack.shotsDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage });
  return file;
}
