/**
 * Helpers for browser checks against the local stack (scripts/local-stack): start and stop it, sign a teacher
 * in, seed a case, issue a receipt, open the student's pad and the teacher's live view, draw at paper
 * coordinates, read ink off a canvas, take screenshots, seed a pad with old ink.
 *
 * Nothing here talks to production. Every browser context made here counts requests to hosts ending in
 * supabase.co and aborts them before they leave the machine; `supabaseCoRequests()` adds the counts up.
 * tests/e2e/local-live.mjs is the worked example.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStack as startLocalStack } from '../../scripts/local-stack/stack.mjs';
import { caseRow, inkStroke, variantAnswerKey, variantItem, variantSnapshot } from '../../scripts/local-stack/fixtures.mjs';

export { caseRow, inkStroke, variantAnswerKey, variantItem, variantSnapshot };

/** Paper units of a pad (src/lib/live/protocol.ts): x 0..1000, y 0..600 per page, pages stacked downward. */
export const PAPER = Object.freeze({ width: 1000, pageHeight: 600 });

export const VIEWPORTS = Object.freeze({
  phone: Object.freeze({ width: 390, height: 844 }),
  phone360: Object.freeze({ width: 360, height: 800 }),
  tablet: Object.freeze({ width: 820, height: 1180 }),
  desktop1366: Object.freeze({ width: 1366, height: 768 }),
  desktop: Object.freeze({ width: 1440, height: 900 }),
});

/** Context profiles matching contract 7.2 (phone touch DPR 3, tablet 820×1180, desktop 1366×768 and 1440×900). */
export const DEVICES = Object.freeze({
  phone: Object.freeze({ viewport: VIEWPORTS.phone, deviceScaleFactor: 3, hasTouch: true, isMobile: true }),
  phone360: Object.freeze({ viewport: VIEWPORTS.phone360, deviceScaleFactor: 3, hasTouch: true, isMobile: true }),
  tablet: Object.freeze({ viewport: VIEWPORTS.tablet, deviceScaleFactor: 2, hasTouch: true }),
  desktop1366: Object.freeze({ viewport: VIEWPORTS.desktop1366, deviceScaleFactor: 1 }),
  desktop: Object.freeze({ viewport: VIEWPORTS.desktop, deviceScaleFactor: 1 }),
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
  padRoot: (item) => `[data-live-item="${item}"] .atx-pad`,
  sheetPad: (item) => `[data-live-item="${item}"] .atx-pad[data-sheet]`,
  sheetContent: (item) => `[data-live-item="${item}"] .atx-pad-sheet-content`,
  sheetRoot: (item) => `[data-live-item="${item}"] [data-sheet-fit-count]`,
  sheetPart: (item, part) => `[data-live-item="${item}"] [data-sheet-part="${part}"]`,
  sheetChoice: (item, index) => `[data-live-item="${item}"] [data-sheet-choice="${index}"]`,
  problemDock: (item) => `[data-live-item="${item}"] [data-problem-dock="${item}"]`,
  replayWrap: (item) => `[data-replay-item="${item}"]`,
  addPageBtn: (item) => `[data-live-item="${item}"] button.atx-pad-add-page-btn`,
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

/**
 * Finds an installed Playwright WebKit binary, if this machine has one. Checks PLAYWRIGHT_WEBKIT_EXECUTABLE,
 * Playwright's own expected path, and ms-playwright caches under HOME and os.userInfo().homedir.
 */
export function findWebKitExecutable() {
  const override = process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE;
  if (override && fs.existsSync(override)) return override;
  const pw = loadPlaywright();
  try {
    const own = pw.webkit?.executablePath?.();
    if (own && fs.existsSync(own)) return own;
  } catch {
    // look in caches below
  }
  const roots = new Set([process.env.PLAYWRIGHT_BROWSERS_PATH].filter(Boolean));
  for (const home of [os.homedir(), (() => { try { return os.userInfo().homedir; } catch { return ''; } })()]) {
    if (!home) continue;
    roots.add(path.join(home, 'Library/Caches/ms-playwright'));
    roots.add(path.join(home, '.cache/ms-playwright'));
  }
  const found = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      const m = /^webkit-(\d+)$/.exec(name);
      if (!m) continue;
      const rev = Number(m[1]);
      for (const bin of ['pw_run.sh', 'minibrowser']) {
        const full = path.join(root, name, bin);
        if (fs.existsSync(full)) {
          found.push({ rev, full });
          break;
        }
      }
    }
  }
  found.sort((a, b) => b.rev - a.rev);
  return found[0]?.full ?? null;
}

/**
 * Launches Playwright WebKit when an installed WebKit build is present on this machine, or returns null
 * (unless `required: true`). Returns `{ browser, executablePath }`.
 */
export async function launchWebKit({ headless = true, required = false } = {}) {
  const pw = loadPlaywright();
  const executablePath = findWebKitExecutable();
  if (!executablePath) {
    if (required) throw new Error('Playwright WebKit executable was not found on this machine');
    return null;
  }
  const browser = await pw.webkit.launch({ headless, executablePath });
  return { browser, executablePath };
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

async function newContext(stack, browser, label, { viewport, storageState, outside, acceptDownloads = true, ...rest }) {
  const context = await browser.newContext({ viewport, locale: 'ko-KR', timezoneId: 'Asia/Seoul', storageState, acceptDownloads, ...rest });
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

/** Reads `data-pages` from a sheet pad canvas when `pages` is omitted, defaulting to 1 on blank pads. */
async function resolvePadPages(page, item, pages) {
  if (typeof pages === 'number' && Number.isFinite(pages) && pages > 0) return pages;
  const attr = await page.locator(SELECTORS.padCanvas(item)).first().getAttribute('data-pages');
  const parsed = Number(attr);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/** Scrolls a pad so that a paper point ([x, y] in paper units) is in the middle of the screen, e.g. before a screenshot. */
export async function showPaper(page, { item = 'reconstructed', point = [PAPER.width / 2, PAPER.pageHeight / 2], pages } = {}) {
  const totalPages = await resolvePadPages(page, item, pages);
  await canvasBox(page, item, point[0] / PAPER.width, point[1] / (PAPER.pageHeight * totalPages));
}

/**
 * Draws one stroke with the mouse, using the tool selected in the pad (the pen at first), through points given
 * in paper units ([x, y], x 0..1000, y 0..600 per page). The pad must be at 100% zoom; when `pages` is omitted
 * it is read from `data-pages` on sheet pads (default 1 on blank pads). The stroke is scrolled into the middle
 * of the screen first, and every point must be free: a toolbar or the answer bar on top of the paper there is
 * reported, not drawn through.
 */
export async function drawStroke(page, { item = 'reconstructed', points, pages, steps = 6 }) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('drawStroke: at least two points');
  const totalPages = await resolvePadPages(page, item, pages);
  const height = PAPER.pageHeight * totalPages;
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
 * On sheet pads (`data-unit-px`), follows `data-pages`, `data-unit-px`, `data-zoom`, `data-pan-x` and `data-pan-y`
 * so zoomed and panned pads map the paper rectangle to the right canvas backing pixels.
 */
export async function inkAt(page, { item = 'reconstructed', rect, pages } = {}) {
  const selector = SELECTORS.padCanvas(item);
  return page.evaluate(
    ({ selector, rect, pages, paper }) => {
      const canvas = document.querySelector(selector);
      if (!canvas) return null;
      let px0;
      let py0;
      let px1;
      let py1;
      const unitPxAttr = canvas.getAttribute('data-unit-px');
      if (unitPxAttr !== null && Number.isFinite(Number(unitPxAttr)) && Number(unitPxAttr) > 0) {
        const unitPx = Number(unitPxAttr);
        const zoom = (Number(canvas.getAttribute('data-zoom')) || 100) / 100;
        const panX = Number(canvas.getAttribute('data-pan-x')) || 0;
        const panY = Number(canvas.getAttribute('data-pan-y')) || 0;
        const bounds = canvas.getBoundingClientRect();
        const cssW = bounds.width || canvas.clientWidth || 1;
        const cssH = bounds.height || canvas.clientHeight || 1;
        const dprX = canvas.width / cssW;
        const dprY = canvas.height / cssH;
        px0 = (panX + rect[0] * unitPx * zoom) * dprX;
        py0 = (panY + rect[1] * unitPx * zoom) * dprY;
        px1 = (panX + rect[2] * unitPx * zoom) * dprX;
        py1 = (panY + rect[3] * unitPx * zoom) * dprY;
      } else {
        const dataPages = Number(canvas.getAttribute('data-pages'));
        const totalPages = typeof pages === 'number' && pages > 0 ? pages : Number.isFinite(dataPages) && dataPages > 0 ? dataPages : 1;
        const sx = canvas.width / paper.width;
        const sy = canvas.height / (paper.pageHeight * totalPages);
        px0 = rect[0] * sx;
        py0 = rect[1] * sy;
        px1 = rect[2] * sx;
        py1 = rect[3] * sy;
      }
      const x0 = Math.max(0, Math.min(canvas.width, Math.floor(Math.min(px0, px1))));
      const y0 = Math.max(0, Math.min(canvas.height, Math.floor(Math.min(py0, py1))));
      const x1 = Math.max(0, Math.min(canvas.width, Math.ceil(Math.max(px0, px1))));
      const y1 = Math.max(0, Math.min(canvas.height, Math.ceil(Math.max(py0, py1))));
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) return { dark: 0, red: 0, blue: 0, total: 0, clipped: true };
      const data = canvas.getContext('2d').getImageData(x0, y0, w, h).data;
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
    { selector, rect, pages: pages ?? null, paper: PAPER },
  );
}

/**
 * Counts ink-like pixels of a pad canvas inside a viewport CSS rectangle `{ x, y, width, height }`
 * (e.g. the expected screen rect computed by `unitBoxToScreenRect` at 150% zoom or after a pan).
 */
export async function inkInViewportRect(page, { item = 'reconstructed', rect }) {
  const selector = SELECTORS.padCanvas(item);
  return page.evaluate(
    ({ selector, rect }) => {
      const canvas = document.querySelector(selector);
      if (!canvas) return null;
      const bounds = canvas.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return null;
      const dprX = canvas.width / bounds.width;
      const dprY = canvas.height / bounds.height;
      const x0 = Math.max(0, Math.min(canvas.width, Math.floor((rect.x - bounds.left) * dprX)));
      const y0 = Math.max(0, Math.min(canvas.height, Math.floor((rect.y - bounds.top) * dprY)));
      const x1 = Math.max(0, Math.min(canvas.width, Math.ceil((rect.x + rect.width - bounds.left) * dprX)));
      const y1 = Math.max(0, Math.min(canvas.height, Math.ceil((rect.y + rect.height - bounds.top) * dprY)));
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) return { dark: 0, red: 0, blue: 0, total: 0, clipped: true };
      const data = canvas.getContext('2d').getImageData(x0, y0, w, h).data;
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
    { selector, rect },
  );
}

/**
 * Waits until a paper rectangle of a pad canvas holds at least `min` more pixels of `color` ('dark' | 'red' |
 * 'blue') than `baseline` (an earlier `inkAt` of the same rectangle; default: none). Returns the last count.
 */
export async function waitForInk(page, { item = 'reconstructed', rect, pages, color = 'dark', min = 20, baseline = null, timeout = TIMEOUT }) {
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

/* ------------------------------------------------------------------ sheet geometry & view */

const rafSettle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

/**
 * Reads a pad's current view attributes (`data-unit-px`, `data-zoom`, `data-pan-x`, `data-pan-y`, `data-pages`,
 * `data-sheet`, `data-fullscreen`, `data-tool`) and the canvas's viewport and backing dimensions.
 */
export async function readPadView(page, { item = 'reconstructed' } = {}) {
  const sectionSel = SELECTORS.padSection(item);
  return page.evaluate((sel) => {
    const section = document.querySelector(sel);
    if (!section) return null;
    const pad = section.querySelector('.atx-pad');
    const canvas = section.querySelector('canvas.atx-pad-canvas');
    if (!pad || !canvas) return null;
    const r = canvas.getBoundingClientRect();
    const num = (v, fallback = null) => {
      if (v === null || v === undefined || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const zoomPercent = num(canvas.getAttribute('data-zoom'), 100);
    return {
      hasSheet: pad.hasAttribute('data-sheet'),
      sheetVersion: pad.getAttribute('data-sheet'),
      fullscreen: pad.getAttribute('data-fullscreen'),
      unitPx: num(canvas.getAttribute('data-unit-px'), null),
      zoomPercent,
      zoom: zoomPercent / 100,
      panX: num(canvas.getAttribute('data-pan-x'), 0),
      panY: num(canvas.getAttribute('data-pan-y'), 0),
      pages: num(canvas.getAttribute('data-pages'), 1),
      tool: canvas.getAttribute('data-tool'),
      canvasRect: { x: r.left, y: r.top, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      canvasBacking: { width: canvas.width, height: canvas.height },
      dpr: window.devicePixelRatio || 1,
    };
  }, sectionSel);
}

/**
 * Computes the expected viewport CSS rect of a sheet part from its unit box `{ x, y, w, h }` and a pad `view`
 * returned by `readPadView` / `readSheetParts`: `screen = canvasRect + pan + unit * unitPx * zoom`.
 */
export function unitBoxToScreenRect(unitBox, view) {
  const scale = view.unitPx * view.zoom;
  const x = view.canvasRect.left + view.panX + unitBox.x * scale;
  const y = view.canvasRect.top + view.panY + unitBox.y * scale;
  const width = unitBox.w * scale;
  const height = unitBox.h * scale;
  return { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height };
}

/**
 * Reads every `data-sheet-part` and `data-sheet-choice` inside a sheet pad, returning both their viewport CSS
 * rects and their paper-unit boxes `(element rect - canvas rect - pan) / (unitPx * zoom)` (contract 7.2),
 * along with `view`, `fitCount`, `fittedCount`, `visible`, `domHeightUnits` and `offsetHeight`.
 */
export async function readSheetParts(page, { item = 'reconstructed' } = {}) {
  const sectionSel = SELECTORS.padSection(item);
  return page.evaluate((sel) => {
    const section = document.querySelector(sel);
    if (!section) return null;
    const pad = section.querySelector('.atx-pad');
    const canvas = section.querySelector('canvas.atx-pad-canvas');
    if (!pad || !canvas) return null;
    const cRect = canvas.getBoundingClientRect();
    const num = (v, fallback = null) => {
      if (v === null || v === undefined || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const unitPx = num(canvas.getAttribute('data-unit-px'), null);
    const zoomPercent = num(canvas.getAttribute('data-zoom'), 100);
    const zoom = zoomPercent / 100;
    const panX = num(canvas.getAttribute('data-pan-x'), 0);
    const panY = num(canvas.getAttribute('data-pan-y'), 0);
    const pages = num(canvas.getAttribute('data-pages'), 1);
    const view = {
      hasSheet: pad.hasAttribute('data-sheet'),
      sheetVersion: pad.getAttribute('data-sheet'),
      fullscreen: pad.getAttribute('data-fullscreen'),
      readOnly: pad.hasAttribute('data-readonly'),
      disabled: pad.hasAttribute('data-disabled'),
      unitPx,
      zoomPercent,
      zoom,
      panX,
      panY,
      pages,
      tool: canvas.getAttribute('data-tool'),
      canvasRect: { x: cRect.left, y: cRect.top, left: cRect.left, top: cRect.top, right: cRect.right, bottom: cRect.bottom, width: cRect.width, height: cRect.height },
      canvasBacking: { width: canvas.width, height: canvas.height },
      dpr: window.devicePixelRatio || 1,
    };
    const scale = unitPx && unitPx > 0 ? unitPx * zoom : null;
    const measure = (el) => {
      const r = el.getBoundingClientRect();
      const screen = { x: r.left, y: r.top, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      const unit = scale
        ? {
            x: (r.left - cRect.left - panX) / scale,
            y: (r.top - cRect.top - panY) / scale,
            w: r.width / scale,
            h: r.height / scale,
            x2: (r.right - cRect.left - panX) / scale,
            y2: (r.bottom - cRect.top - panY) / scale,
            cx: (r.left + r.width / 2 - cRect.left - panX) / scale,
            cy: (r.top + r.height / 2 - cRect.top - panY) / scale,
          }
        : null;
      return { unit, screen };
    };
    const content = pad.querySelector('.atx-pad-sheet-content');
    const sheetRoot = content?.querySelector('[data-sheet-fit-count]') || content?.querySelector('.xs1') || content?.firstElementChild || null;
    const parts = {};
    if (content) {
      for (const el of content.querySelectorAll('[data-sheet-part]')) {
        const key = el.getAttribute('data-sheet-part');
        if (key) parts[key] = measure(el);
      }
    }
    const choices = {};
    if (content) {
      for (const el of content.querySelectorAll('[data-sheet-choice]')) {
        const key = el.getAttribute('data-sheet-choice');
        if (key !== null) choices[key] = measure(el);
      }
    }
    const fitCount = sheetRoot ? num(sheetRoot.getAttribute('data-sheet-fit-count'), null) : null;
    const fittedCount = content ? content.querySelectorAll('[data-sheet-fitted]').length : 0;
    const rootBox = sheetRoot ? measure(sheetRoot) : null;
    const fontsAttr = sheetRoot?.getAttribute('data-sheet-fonts') ?? null;
    const firstLine = content?.querySelector('.xs1-ln') ?? null;
    const visible = Boolean(
      sheetRoot &&
        fontsAttr !== 'wait' &&
        getComputedStyle(sheetRoot).visibility !== 'hidden' &&
        (!firstLine || getComputedStyle(firstLine).visibility !== 'hidden'),
    );
    return {
      view,
      fitCount,
      fittedCount,
      fontsState: fontsAttr,
      visible,
      domHeightUnits: rootBox?.unit?.h ?? null,
      offsetHeight: sheetRoot ? sheetRoot.offsetHeight : null,
      rootBox,
      parts,
      choices,
    };
  }, sectionSel);
}

/** Reads a single `data-sheet-part` or `data-sheet-choice` box in paper units and viewport CSS pixels. */
export async function readSheetPart(page, { item = 'reconstructed', part, choice } = {}) {
  const all = await readSheetParts(page, { item });
  if (!all) return null;
  const entry = part !== undefined ? all.parts[String(part)] : choice !== undefined ? all.choices[String(choice)] : all.rootBox;
  return entry ? { view: all.view, ...entry } : null;
}

/**
 * Waits until a pad shows its settled sheet: `.atx-pad[data-sheet]`, valid `data-unit-px`, `[data-sheet-fit-count]`
 * present, sheet fonts settled and text visible, pad interactive (not in the `preparing` draft state, unless
 * `readOnly`), and `stem` part rendered. Returns `readSheetParts`.
 */
export async function waitForSheet(page, { item = 'reconstructed', timeout = TIMEOUT } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await readSheetParts(page, { item });
    const interactiveOrReadOnly = Boolean(last?.view?.readOnly || !last?.view?.disabled);
    if (last?.view?.hasSheet && last.view.unitPx > 0 && last.fitCount !== null && last.visible && interactiveOrReadOnly && last.parts?.stem) {
      await rafSettle(page);
      return readSheetParts(page, { item });
    }
    await sleep(100);
  }
  throw new Error(`sheet did not settle for item "${item}" within ${timeout / 1000} s (last state: ${JSON.stringify(last ? { hasSheet: last.view?.hasSheet, unitPx: last.view?.unitPx, fitCount: last.fitCount, fontsState: last.fontsState, visible: last.visible, disabled: last.view?.disabled, readOnly: last.view?.readOnly, parts: Object.keys(last.parts || {}) } : null)})`);
}

/**
 * Verifies that the bundled sheet serif font (`BaeumSheetSerif1`) loaded from the app's own origin and that no
 * font resource was loaded from an outside host (used with `outside: 'block'`).
 */
export async function checkSheetFontLocal(page, localOrigin) {
  return page.evaluate(async (origin) => {
    await document.fonts.ready;
    const loadedFaces = [...document.fonts]
      .filter((f) => /BaeumSheetSerif1/i.test(String(f.family || '')) && f.status === 'loaded')
      .map((f) => ({ family: f.family, status: f.status, unicodeRange: f.unicodeRange }));
    const fontCheck = document.fonts.check('36px BaeumSheetSerif1', '직각삼각형');
    const resources = performance.getEntriesByType('resource').map((r) => ({ name: r.name, initiatorType: r.initiatorType }));
    const fontResources = resources.filter((r) => /\.woff2?(?:\?|$)/i.test(r.name));
    const localFontResources = fontResources.filter((r) => r.name.startsWith(origin));
    const externalFontResources = fontResources.filter((r) => !r.name.startsWith(origin) && !r.name.startsWith('data:'));
    return {
      loadedFaceCount: loadedFaces.length,
      fontCheck,
      localFontResources: localFontResources.length,
      externalFontResources,
    };
  }, localOrigin);
}

/* ------------------------------------------------------------------ pad controls (contract 7.2) */

/**
 * Opens or closes `.atx-pad-bottom` on narrow viewports where it sits behind `.atx-pad-controls-toggle`.
 * Returns `true` when the toggle button was clicked, `false` when the bar was already in the requested state
 * (including desktop viewports where the bottom bar is always visible).
 */
export async function setPadBottomBar(page, { item = 'reconstructed', open = true } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const toggle = section.locator('button.atx-pad-controls-toggle').first();
  if (!(await toggle.isVisible().catch(() => false))) return false;
  const expanded = (await toggle.getAttribute('aria-expanded')) === 'true';
  if (expanded === open) return false;
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  const bar = section.locator('.atx-pad-bottom').first();
  await bar.waitFor({ state: open ? 'visible' : 'hidden' });
  await rafSettle(page);
  return true;
}

/**
 * Zooms a pad to `target` percent (default 150) using the pad's own `+` / `−` / reset buttons in the bottom bar.
 * Opens and closes the mobile bottom bar automatically on phone viewports.
 */
export async function zoomPadTo(page, { item = 'reconstructed', target = 150 } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const canvas = section.locator('canvas.atx-pad-canvas').first();
  await canvas.waitFor();
  const toggled = await setPadBottomBar(page, { item, open: true });
  try {
    if (target === 100) {
      const btn = section.locator('.atx-pad-zoom button[aria-label="확대/축소 초기화"]').first();
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
    } else {
      for (let step = 0; step < 25; step += 1) {
        const cur = Number((await canvas.getAttribute('data-zoom')) || 100);
        if (cur === target) break;
        const label = cur < target ? '확대' : '축소';
        const btn = section.locator(`.atx-pad-zoom button[aria-label="${label}"]`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        await rafSettle(page);
      }
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (Number((await canvas.getAttribute('data-zoom')) || 100) === target) break;
      await sleep(50);
    }
    const finalZoom = Number((await canvas.getAttribute('data-zoom')) || 100);
    if (finalZoom !== target) throw new Error(`zoomPadTo: expected ${target}%, got ${finalZoom}%`);
    await rafSettle(page);
  } finally {
    if (toggled) await setPadBottomBar(page, { item, open: false }).catch(() => {});
  }
  return readPadView(page, { item });
}

const PRIMARY_TOOL_LABELS = { select: '선택', pen: '그리기', highlighter: '형광펜', eraser: '지우개' };
const MORE_TOOL_LABELS = { hand: '손', rect: '사각형', diamond: '다이아몬드', ellipse: '타원', arrow: '화살표', line: '선', text: '텍스트' };

/** Selects a tool on a pad via its toolbar pill or 「도구 더 보기」 menu (e.g. `'hand'`, `'pen'`). */
export async function selectPadTool(page, { item = 'reconstructed', tool = 'hand' } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const canvas = section.locator('canvas.atx-pad-canvas').first();
  await canvas.waitFor();
  if ((await canvas.getAttribute('data-tool')) === tool) return;
  if (PRIMARY_TOOL_LABELS[tool]) {
    const btn = section.locator(`.atx-pad-toolbar button[aria-label^="${PRIMARY_TOOL_LABELS[tool]} -"]`).first();
    await btn.scrollIntoViewIfNeeded();
    await btn.click();
  } else if (MORE_TOOL_LABELS[tool]) {
    const moreBtn = section.locator('button[aria-label="도구 더 보기"]').first();
    await moreBtn.scrollIntoViewIfNeeded();
    await moreBtn.click();
    const menuItem = section.locator(`.atx-pad-more-menu button[role="menuitemradio"][aria-label^="${MORE_TOOL_LABELS[tool]} -"]`).first();
    await menuItem.waitFor({ state: 'visible' });
    await menuItem.click();
  } else {
    throw new Error(`selectPadTool: unknown tool "${tool}"`);
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if ((await canvas.getAttribute('data-tool')) === tool) return;
    await sleep(50);
  }
  throw new Error(`selectPadTool: canvas data-tool is "${await canvas.getAttribute('data-tool')}", expected "${tool}"`);
}

/**
 * Pans a zoomed pad by dragging with the hand tool by `(dx, dy)` CSS pixels. Picks an uncovered point inside
 * the visible intersection of the canvas and viewport so sticky toolbars never intercept the drag.
 * Returns `{ before, after }` views.
 */
export async function panPad(page, { item = 'reconstructed', dx = 45, dy = 45, steps = 8 } = {}) {
  await setPadBottomBar(page, { item, open: false }).catch(() => {});
  await selectPadTool(page, { item, tool: 'hand' });
  const before = await readPadView(page, { item });
  if (!before) throw new Error(`panPad: no pad canvas for item "${item}"`);
  const canvas = page.locator(SELECTORS.padCanvas(item)).first();
  // Scroll the vertical middle of the canvas into view if it is currently outside the viewport.
  await canvas.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const visTop = Math.max(0, r.top);
    const visBot = Math.min(window.innerHeight, r.bottom);
    if (visBot - visTop < 140) {
      const target = r.top + Math.min(r.height / 2, 240) - window.innerHeight / 2;
      window.scrollBy({ top: target, behavior: 'instant' });
    }
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const start = await canvas.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x0 = Math.max(8, r.left + 12);
    const x1 = Math.min(window.innerWidth - 8, r.right - 12);
    const y0 = Math.max(76, r.top + 12);
    const y1 = Math.min(window.innerHeight - 130, r.bottom - 12);
    const candidates = [
      [(x0 + x1) / 2, (y0 + y1) / 2],
      [(x0 + x1) / 2, y0 + (y1 - y0) * 0.35],
      [(x0 + x1) / 2, y0 + (y1 - y0) * 0.65],
      [x0 + (x1 - x0) * 0.35, (y0 + y1) / 2],
      [x0 + (x1 - x0) * 0.65, (y0 + y1) / 2],
    ];
    for (const [x, y] of candidates) {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && document.elementFromPoint(x, y) === el) return { x, y };
    }
    return null;
  });
  if (!start) throw new Error('panPad: could not find an uncovered point on the canvas to drag');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + dx, start.y + dy, { steps });
  await page.mouse.up();
  await rafSettle(page);
  const after = await readPadView(page, { item });
  return { before, after };
}

/** Clicks 「종이 추가」 on a pad and waits until its page count increases by 1. Returns the new page count. */
export async function addPadPage(page, { item = 'reconstructed', timeout = TIMEOUT } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const readPages = async () => {
    const attr = await section.locator('canvas.atx-pad-canvas').first().getAttribute('data-pages');
    if (attr && Number.isFinite(Number(attr)) && Number(attr) > 0) return Number(attr);
    const info = await section.locator('.atx-pad-page-info').first().textContent().catch(() => '');
    const m = /종이\s*(\d+)쪽/.exec(String(info || ''));
    return m ? Number(m[1]) : 1;
  };
  const before = await readPages();
  const btn = section.locator('button.atx-pad-add-page-btn').first();
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const cur = await readPages();
    if (cur >= before + 1) {
      await rafSettle(page);
      return cur;
    }
    await sleep(80);
  }
  throw new Error(`addPadPage: page count stayed at ${before} after clicking 「종이 추가」`);
}

/** Enters pad fullscreen (native or CSS fallback overlay) via 「전체 화면」. Returns updated `readPadView`. */
export async function enterPadFullscreen(page, { item = 'reconstructed' } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const toggled = await setPadBottomBar(page, { item, open: true });
  const btn = section.locator('button[aria-label="전체 화면"]').first();
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  await section.locator('.atx-pad[data-fullscreen]').first().waitFor();
  if (toggled) await setPadBottomBar(page, { item, open: false }).catch(() => {});
  await rafSettle(page);
  return readPadView(page, { item });
}

/** Exits pad fullscreen via 「전체 화면 끝내기」. Returns updated `readPadView`. */
export async function exitPadFullscreen(page, { item = 'reconstructed' } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const toggled = await setPadBottomBar(page, { item, open: true });
  const btn = section.locator('button[aria-label="전체 화면 끝내기"]').first();
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const fsAttr = await section.locator('.atx-pad').first().getAttribute('data-fullscreen');
    if (!fsAttr) break;
    await sleep(60);
  }
  if (toggled) await setPadBottomBar(page, { item, open: false }).catch(() => {});
  await rafSettle(page);
  return readPadView(page, { item });
}

/** Switches the teacher's live view between `'live'` (실시간 동시필기) and `'replay'` (풀이 리플레이). */
export async function switchTeacherLiveMode(page, mode = 'replay', { item = 'reconstructed' } = {}) {
  const label = mode === 'replay' ? '풀이 리플레이' : '실시간 동시필기';
  await page.locator('.teacher-live-mode-wrap').getByText(label, { exact: true }).first().click();
  if (mode === 'replay') {
    await page.locator(`${SELECTORS.replayWrap(item)} canvas.atx-pad-canvas`).first().waitFor();
  } else {
    await page.locator(SELECTORS.replayWrap(item)).first().waitFor({ state: 'detached' }).catch(() => {});
    await page.locator(SELECTORS.padCanvas(item)).first().waitFor();
  }
  await rafSettle(page);
}

/**
 * Triggers the sheet pad's PNG export button (「문제와 풀이를 그림으로 저장」) and returns the downloaded PNG
 * bytes and filename. Opens and closes the mobile bottom bar automatically on phone viewports.
 */
export async function downloadSheetPng(page, { item = 'reconstructed', saveTo = null, timeout = 30_000 } = {}) {
  const section = page.locator(SELECTORS.padSection(item)).first();
  const toggled = await setPadBottomBar(page, { item, open: true });
  try {
    const btn = section.locator('button[aria-label="문제와 풀이를 그림으로 저장"]').first();
    await btn.waitFor({ state: 'visible', timeout: 5_000 });
    await btn.scrollIntoViewIfNeeded();
    const [download] = await Promise.all([page.waitForEvent('download', { timeout }), btn.click()]);
    const suggestedFilename = download.suggestedFilename();
    let finalPath = saveTo;
    if (finalPath) {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      await download.saveAs(finalPath);
    } else {
      finalPath = await download.path();
    }
    if (!finalPath || !fs.existsSync(finalPath)) throw new Error('downloadSheetPng: download produced no file on disk');
    const buffer = fs.readFileSync(finalPath);
    return { suggestedFilename, path: finalPath, buffer };
  } finally {
    if (toggled) await setPadBottomBar(page, { item, open: false }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ raw live socket */

/**
 * Connects a raw WebSocket straight to a receipt's live room on the local stack, bypassing the browser client.
 * Used for contract 7.2 check 5 (sending an op without `sv` to simulate an old tab writing first or against a
 * sheet note). Waits for the room's initial `hello` message before resolving.
 */
export async function connectRawLiveSocket(stack, { role = 'student', shareToken, receiptId, session, timeout = TIMEOUT } = {}) {
  const { default: WebSocket } = await import('ws');
  let wsUrl;
  if (role === 'student') {
    if (!shareToken) throw new Error('connectRawLiveSocket(student): shareToken is required');
    wsUrl = `${stack.origin.replace(/^http/, 'ws')}/api/public/receipts/${encodeURIComponent(shareToken)}/live`;
  } else if (role === 'teacher') {
    if (!receiptId || !session) throw new Error('connectRawLiveSocket(teacher): receiptId and session are required');
    const ticket = await teacherApi(stack, session, `/api/receipts/${receiptId}/live/ticket`, { method: 'POST' });
    wsUrl = ticket.wsUrl;
  } else {
    throw new Error(`connectRawLiveSocket: unknown role "${role}"`);
  }

  const ws = new WebSocket(wsUrl, { headers: { Origin: stack.origin } });
  const messages = [];
  const waiters = [];
  let closed = false;
  let closeInfo = null;

  const notify = (msg) => {
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(msg)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  };

  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`raw socket open timed out after ${timeout / 1000} s`)), timeout);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`raw socket upgrade refused with HTTP ${res.statusCode}`));
    });
  });

  ws.on('message', (raw) => {
    try {
      notify(JSON.parse(String(raw)));
    } catch {
      notify({ t: '__raw', raw: String(raw) });
    }
  });
  ws.on('close', (code, reason) => {
    closed = true;
    closeInfo = { code, reason: String(reason || '') };
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error(`raw socket closed (${code} ${closeInfo.reason}) while waiting for message`));
    }
  });

  const waitFor = (predicate, ms = timeout) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (closed) return Promise.reject(new Error(`raw socket already closed (${closeInfo?.code})`));
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`raw socket did not receive matching message within ${ms / 1000} s (seen: ${messages.map((m) => m.t).join(', ')})`));
        }, ms),
      };
      waiters.push(entry);
    });
  };

  await opened;
  const hello = await waitFor((m) => m.t === 'hello', timeout);

  const send = (msg) => {
    ws.send(JSON.stringify(msg));
  };
  const sendOp = (op, { sv, cid = `raw-${crypto.randomUUID().slice(0, 10)}` } = {}) => {
    const payload = sv === undefined ? { t: 'op', cid, op } : { t: 'op', cid, op, sv };
    send(payload);
    return cid;
  };
  const sendOpWithoutSv = (op, cid) => sendOp(op, { cid });
  const close = () =>
    new Promise((resolve) => {
      if (closed || ws.readyState === WebSocket.CLOSED) return resolve();
      const timer = setTimeout(resolve, 1_500);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.close();
    });

  return { ws, hello, messages, send, sendOp, sendOpWithoutSv, waitFor, close };
}

/* ------------------------------------------------------------------ baseline & PNG analysis */

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * Fixed scenario for contract 7.2 check 4 (old blank pad pixel-for-pixel equality against pre-wave-2 baseline).
 * Kept here so the one-time baseline capture and the live check use the exact same viewport, DPR and strokes.
 */
export const OLD_INK_BASELINE_SCENARIO = Object.freeze({
  item: 'reconstructed',
  pages: 1,
  studentLabel: '8번',
  contextOptions: Object.freeze({ ...DEVICES.phone, outside: 'block' }),
  strokes: Object.freeze([
    Object.freeze({
      id: 'old-baseline-s1',
      tool: 'pen',
      color: '#1e1e1e',
      width: 4,
      author: 'student',
      t0: 1700000000000,
      t1: 1700000000400,
      points: Object.freeze([
        Object.freeze({ x: 180, y: 160 }),
        Object.freeze({ x: 420, y: 220 }),
        Object.freeze({ x: 720, y: 180 }),
      ]),
    }),
    Object.freeze({
      id: 'old-baseline-s2',
      tool: 'pen',
      color: '#1971c2',
      width: 4,
      author: 'student',
      t0: 1700000001000,
      t1: 1700000001400,
      points: Object.freeze([
        Object.freeze({ x: 200, y: 320 }),
        Object.freeze({ x: 500, y: 380 }),
        Object.freeze({ x: 800, y: 320 }),
      ]),
    }),
    Object.freeze({
      id: 'old-baseline-t1',
      tool: 'pen',
      color: '#e03131',
      width: 4,
      author: 'teacher',
      t0: 1700000002000,
      t1: 1700000002400,
      points: Object.freeze([
        Object.freeze({ x: 220, y: 440 }),
        Object.freeze({ x: 780, y: 440 }),
      ]),
    }),
  ]),
});

/**
 * Captures the exact backing pixels of a pad's `<canvas>` as a PNG buffer plus dimensions and SHA-256 hashes
 * (both raw PNG bytes and uncompressed RGBA pixel bytes).
 */
export async function captureCanvasPng(page, { item = 'reconstructed' } = {}) {
  await rafSettle(page);
  const selector = SELECTORS.padCanvas(item);
  const meta = await page.evaluate(async (sel) => {
    const canvas = document.querySelector(sel);
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const dataUrl = canvas.toDataURL('image/png');
    const ctx = canvas.getContext('2d');
    const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let rgbaSha256 = null;
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', rgba);
      rgbaSha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    return {
      dataUrl,
      width: canvas.width,
      height: canvas.height,
      cssWidth: rect.width,
      cssHeight: rect.height,
      dpr: window.devicePixelRatio || 1,
      rgbaSha256,
    };
  }, selector);
  if (!meta) throw new Error(`captureCanvasPng: no canvas for item "${item}"`);
  const b64 = meta.dataUrl.replace(/^data:image\/png;base64,/, '');
  const buffer = Buffer.from(b64, 'base64');
  return {
    buffer,
    width: meta.width,
    height: meta.height,
    cssWidth: meta.cssWidth,
    cssHeight: meta.cssHeight,
    dpr: meta.dpr,
    pngSha256: sha256Hex(buffer),
    rgbaSha256: meta.rgbaSha256,
  };
}

/**
 * Compares two PNG buffers pixel for pixel (decoded RGBA via the browser's PNG decoder), returning whether
 * dimensions and every RGBA channel match exactly (`diffPixels === 0`).
 */
export async function comparePngExact(page, bufA, bufB) {
  const pngSha256A = sha256Hex(bufA);
  const pngSha256B = sha256Hex(bufB);
  const res = await page.evaluate(
    async ({ b64A, b64B }) => {
      const decode = (b64) =>
        new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            resolve({ w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data });
          };
          img.onerror = () => reject(new Error('PNG decode failed'));
          img.src = `data:image/png;base64,${b64}`;
        });
      const a = await decode(b64A);
      const b = await decode(b64B);
      if (a.w !== b.w || a.h !== b.h) {
        return { equal: false, widthA: a.w, heightA: a.h, widthB: b.w, heightB: b.h, diffPixels: a.w * a.h, maxChannelDiff: 255 };
      }
      let diffPixels = 0;
      let maxChannelDiff = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        const d = Math.max(
          Math.abs(a.data[i] - b.data[i]),
          Math.abs(a.data[i + 1] - b.data[i + 1]),
          Math.abs(a.data[i + 2] - b.data[i + 2]),
          Math.abs(a.data[i + 3] - b.data[i + 3]),
        );
        if (d > 0) {
          diffPixels += 1;
          if (d > maxChannelDiff) maxChannelDiff = d;
        }
      }
      return { equal: diffPixels === 0, widthA: a.w, heightA: a.h, widthB: b.w, heightB: b.h, diffPixels, maxChannelDiff };
    },
    { b64A: bufA.toString('base64'), b64B: bufB.toString('base64') },
  );
  return { ...res, pngSha256A, pngSha256B };
}

/**
 * Decodes an exported sheet PNG (`exportSheetPng`, whose width represents `PAPER.width = 1000` units at scale
 * `img.naturalWidth / 1000`) and counts `dark`, `red`, `blue` and `nonWhite` pixels in each named paper-unit
 * rectangle `[x0, y0, x1, y1]`.
 */
export async function analyzePngPaperRects(page, pngBuffer, rectsByName) {
  return page.evaluate(
    async ({ b64, rectsByName, paperW }) => {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('PNG decode failed'));
        el.src = `data:image/png;base64,${b64}`;
      });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const scale = c.width / paperW;
      const results = {};
      for (const [name, rect] of Object.entries(rectsByName)) {
        const x0 = Math.max(0, Math.min(c.width, Math.floor(rect[0] * scale)));
        const y0 = Math.max(0, Math.min(c.height, Math.floor(rect[1] * scale)));
        const x1 = Math.max(0, Math.min(c.width, Math.ceil(rect[2] * scale)));
        const y1 = Math.max(0, Math.min(c.height, Math.ceil(rect[3] * scale)));
        const w = x1 - x0;
        const h = y1 - y0;
        if (w <= 0 || h <= 0) {
          results[name] = { dark: 0, red: 0, blue: 0, nonWhite: 0, total: 0, clipped: true };
          continue;
        }
        const data = ctx.getImageData(x0, y0, w, h).data;
        const count = { dark: 0, red: 0, blue: 0, nonWhite: 0, total: w * h };
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
          if (a < 128) continue;
          if (r < 245 || g < 245 || b < 245) count.nonWhite += 1;
          if (Math.max(r, g, b) < 145) count.dark += 1;
          else if (r > g + 65 && r > b + 65) count.red += 1;
          else if (b > r + 65 && b > g + 35) count.blue += 1;
        }
        results[name] = count;
      }
      return { width: c.width, height: c.height, scale, rects: results };
    },
    { b64: pngBuffer.toString('base64'), rectsByName, paperW: PAPER.width },
  );
}

/* ------------------------------------------------------------------ evidence */

/** Saves a screenshot under the stack's run directory and returns its path. */
export async function shot(stack, page, name, { fullPage = false } = {}) {
  const file = path.join(stack.shotsDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage });
  return file;
}

/** Saves a screenshot to an explicit path (creating parent directories as needed) and returns that path. */
export async function shotTo(filePath, page, { fullPage = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await page.screenshot({ path: filePath, fullPage });
  return filePath;
}
