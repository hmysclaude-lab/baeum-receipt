#!/usr/bin/env node
/**
 * The live pad, end to end, in real browsers, with no production contact:
 *   node tests/e2e/local-live.mjs        (from the repository root; builds, starts the stack, runs, stops)
 *
 * A signed-in teacher opens a seeded case, issues the receipt of a 5-choice variant item with a figure, a
 * student opens the link on a phone, draws and answers on the pad, the teacher watches it live and writes on
 * the same paper, and the student sees it. Everything Supabase is the pretend server of scripts/local-stack.
 *
 * Prints one line per step (`PASS <step>` or `FAIL <step> <reason>`), then `supabase.co requests: <n>`, and
 * `LOCAL STACK SCENARIO PASSED` only when every step passed and that number is 0. Exit code 0 or 1.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { proveIsolation } from '../../scripts/local-stack/stack.mjs';
import * as h from './local-helpers.mjs';

const ITEM = 'reconstructed';
// Paper units (x 0..1000, y 0..600): one line by the student, one below it by the teacher.
const STUDENT_LINE = [
  [300, 330],
  [700, 330],
];
const TEACHER_LINE = [
  [300, 450],
  [700, 450],
];
const around = ([[x0, y0], [x1, y1]]) => [Math.min(x0, x1) - 20, Math.min(y0, y1) - 30, Math.max(x0, x1) + 20, Math.max(y0, y1) + 30];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 400);

let failed = false;
const note = (line) => console.log(`NOTE ${line}`);

/** Runs one step. After the first failure the remaining steps are skipped (they depend on it). */
async function step(name, run) {
  if (failed) return undefined;
  try {
    const detail = await run();
    console.log(`PASS ${name}${typeof detail === 'string' && detail ? ` (${detail})` : ''}`);
    return true;
  } catch (err) {
    failed = true;
    console.log(`FAIL ${name} ${oneLine(err?.message || err)}`);
    return false;
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function until(read, ok, what, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (ok(last)) return last;
    await sleep(120);
  }
  throw new Error(`${what} (last seen: ${oneLine(JSON.stringify(last))})`);
}

const near = (point, [x, y], tolerance = 4) => Math.abs(point.x - x) <= tolerance && Math.abs(point.y - y) <= tolerance;

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

let stack = null;
let browser = null;
let supabaseCo = -1;

try {
  await step('local stack started', async () => {
    // Only what a reader needs while waiting: a slot that is not free yet, a build that is tried again.
    stack = await h.startStack({ log: (line) => /waiting|trying again/.test(line) && note(line) });
    return `Worker ${stack.origin}, pretend Supabase ${stack.supabaseUrl}; ${stack.clientBuild.reused ? 'client build reused' : `client built in ${stack.clientBuild.seconds} s`}`;
  });

  await step('Worker is wired to the pretend Supabase only', async () => {
    const facts = await proveIsolation(stack);
    return `variables file ${facts.variablesFile}; bindings ${facts.workerBindings.join(' ')}; connect-src ${facts.connectSrc.join(' ')}; env ${facts.health.env}; AI keys none`;
  });

  let seeded;
  let teacher;
  await step('teacher signed in', async () => {
    browser = await h.launchBrowser();
    seeded = h.seedCase(stack);
    teacher = await h.signInTeacher(stack, browser, { outside: 'block' });
    await h.openTeacherApp(stack, teacher);
    await teacher.page.getByText(teacher.user.email).first().waitFor();
    return teacher.user.email;
  });

  await step('seeded case opened with the variant item', async () => {
    await h.openCase(teacher.page, seeded);
    const card = teacher.page.locator(h.SELECTORS.variantCard).first();
    await card.getByText('직각삼각형').first().waitFor();
    await card.locator('figure.ac-figure').first().waitFor();
    return `"${seeded.title}", ${seeded.items[0].choices.length} choices, figure drawn`;
  });

  let receipt;
  await step('receipt issued (QR·학생 링크 발급)', async () => {
    receipt = await h.issueReceipt(stack, teacher.page);
    const { row } = receipt;
    const item = row.snapshot.reconstructedItem;
    check(row.memo_enabled === true && row.live_scope === 'case' && row.case_id === seeded.id, 'the receipt was not issued with the case pad on');
    check(item?.figure?.kind === 'geometry', 'the Worker dropped the figure (it did not pass the gate)');
    check(item.choices?.length === 5 && item.box?.items?.length === 2, 'the item lost its choices or its box');
    check(row.answer_key?.reconstructed?.choiceId === '3', 'the answer key was not stored');
    const shown = await h.readPublicReceipt(stack, receipt.shareToken);
    const leaked = JSON.stringify(shown).match(/"(answer|answer_key|answerKey|explanation|solutionSteps|analysis)"/);
    check(!leaked, `the student's copy of the receipt carries ${leaked?.[1]}`);
    check(shown.live?.items?.includes(ITEM) && shown.live.wsUrl.startsWith(stack.origin.replace(/^http/, 'ws')), 'the student link has no local pad address');
    return `${receipt.shareUrl}, serial ${row.serial_no}`;
  });

  let student;
  await step('student link opens the pad on a phone', async () => {
    student = await h.newStudentContext(stack, browser, { viewport: h.VIEWPORTS.phone, outside: 'block' });
    await h.openStudentReceipt(student.page, receipt.shareUrl, { item: ITEM });
    const size = student.page.viewportSize();
    check(size.width === 390 && size.height === 844, `viewport is ${size.width}×${size.height}`);
    const choices = await student.page.locator(h.SELECTORS.padSection(ITEM)).locator('[data-choice-id]').count();
    check(choices === 5, `the pad shows ${choices} choices`);
    await student.page.locator('figure.ac-figure').first().waitFor();
    const sessions = (await student.context.storageState()).origins.flatMap((o) => o.localStorage).filter((entry) => /auth-token/.test(entry.name));
    check(sessions.length === 0, 'the student context holds a sign-in session');
    return `${size.width}×${size.height}, pad connected, ①~⑤ and the figure shown`;
  });

  await step('teacher live view opened', async () => {
    await h.openTeacherLive(teacher.page, receipt);
    await teacher.page.locator('[data-student-online="true"]').first().waitFor();
    await student.page.locator('[data-teacher-present="true"]').first().waitFor();
    return 'both sides connected to the same room';
  });

  let teacherBefore;
  await step('student draws a stroke', async () => {
    teacherBefore = await h.inkAt(teacher.page, { item: ITEM, rect: around(STUDENT_LINE) });
    const own = await h.inkAt(student.page, { item: ITEM, rect: around(STUDENT_LINE) });
    await h.drawStroke(student.page, { item: ITEM, points: STUDENT_LINE });
    await h.waitForInk(student.page, { item: ITEM, rect: around(STUDENT_LINE), baseline: own });
    const strokes = await until(
      async () => (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items[ITEM]?.strokes ?? [],
      (list) => list.length === 1,
      'the room does not hold exactly one stroke',
    );
    const [s] = strokes;
    check(s.author === 'student', `the stroke is stamped as written by ${s.author}`);
    check(near(s.points[0], STUDENT_LINE[0]) && near(s.points.at(-1), STUDENT_LINE[1]), `the stroke is at (${s.points[0].x}, ${s.points[0].y})–(${s.points.at(-1).x}, ${s.points.at(-1).y}), not where it was drawn`);
    return `paper (${s.points[0].x}, ${s.points[0].y}) to (${s.points.at(-1).x}, ${s.points.at(-1).y}), author ${s.author}`;
  });

  await step("teacher's live view shows the stroke", async () => {
    const seen = await h.waitForInk(teacher.page, { item: ITEM, rect: around(STUDENT_LINE), baseline: teacherBefore, color: 'dark' });
    return `${seen.dark - teacherBefore.dark} new dark pixels on the teacher's canvas`;
  });

  await step('student picks an answer', async () => {
    await h.pickChoice(student.page, { item: ITEM, choiceId: '3' });
    await until(
      async () => (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items[ITEM]?.answer,
      (answer) => answer?.choiceId === '3',
      'the room did not get choice ③',
    );
    return '③ reached the room';
  });

  await step('student submits and the teacher sees it graded', async () => {
    await h.submitAnswer(student.page, { item: ITEM });
    const state = await until(
      async () => (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items[ITEM],
      (it) => it?.submitCount === 1,
      'the submission did not reach the room',
    );
    check(state.result?.correct === true, 'the server did not grade ③ as correct against the stored answer key');
    await teacher.page.locator(h.SELECTORS.padSection(ITEM)).getByText('○ 정답', { exact: true }).first().waitFor();
    await sleep(400); // the same news has reached the student's page by now
    check((await student.page.locator('.live-result-card').count()) === 0, 'the student was shown the result although answers are not revealed');
    return 'submitted once, graded correct, shown to the teacher only';
  });

  await step('teacher co-writes and the student sees it', async () => {
    const before = await h.inkAt(student.page, { item: ITEM, rect: around(TEACHER_LINE) });
    await h.drawStroke(teacher.page, { item: ITEM, points: TEACHER_LINE });
    const seen = await h.waitForInk(student.page, { item: ITEM, rect: around(TEACHER_LINE), baseline: before, color: 'red' });
    const strokes = await until(
      async () => (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items[ITEM]?.strokes ?? [],
      (list) => list.length === 2,
      'the room does not hold both strokes',
    );
    const mine = strokes.find((s) => s.author === 'teacher');
    check(mine && near(mine.points[0], TEACHER_LINE[0]) && near(mine.points.at(-1), TEACHER_LINE[1]), "the teacher's stroke is not where it was drawn");
    await h.shot(stack, student.page, 'student-phone-cowriting');
    await h.shot(stack, teacher.page, 'teacher-live-view');
    return `${seen.red - before.red} new red pixels on the student's canvas; room holds 1 student + 1 teacher stroke`;
  });

  await step('room saved the solution to the pretend database', async () => {
    // The room writes its summary row on submit and again a few seconds after the last stroke (its alarm).
    const row = await until(
      async () => stack.supabase.rows('receipt_solutions', (r) => r.receipt_id === receipt.id && r.item_key === ITEM)[0],
      (r) => r?.strokes?.length === 2 && r.submit_count === 1,
      'the saved copy does not have both strokes and the submission',
      25_000,
    );
    check(row.stroke_count === 2 && row.answer?.choiceId === '3' && row.result?.correct === true, 'the saved copy is incomplete');
    return 'receipt_solutions: 2 strokes, 1 submission, answer ③';
  });

  await step('pad seeded with old ink shows it to student and teacher', async () => {
    const second = await h.issueReceiptByApi(stack, teacher.session, { studentLabel: '8번' });
    // Blue for the student's old line: unlike black, it cannot be mistaken for anything printed on the paper.
    const old = [h.inkStroke({ points: [[200, 200], [800, 200]], color: '#1971c2' }), h.inkStroke({ points: [[200, 260], [800, 260]], author: 'teacher' })];
    await h.seedOldInk(stack, teacher.session, { receipt: second, item: ITEM, strokes: old });
    const tablet = await h.newStudentContext(stack, browser, { viewport: h.VIEWPORTS.tablet, label: 'student-tablet', outside: 'block' });
    await h.openStudentReceipt(tablet.page, second.shareUrl, { item: ITEM });
    await h.waitForInk(tablet.page, { item: ITEM, rect: [180, 180, 820, 220], color: 'blue', min: 100 });
    await h.waitForInk(tablet.page, { item: ITEM, rect: [180, 240, 820, 280], color: 'red', min: 100 });
    await h.showPaper(tablet.page, { item: ITEM, point: [500, 230] });
    await h.shot(stack, tablet.page, 'student-tablet-old-ink');
    await h.closeTeacherLive(teacher.page);
    await h.openTeacherLive(teacher.page, second);
    await h.waitForInk(teacher.page, { item: ITEM, rect: [180, 180, 820, 220], color: 'blue', min: 100 });
    await h.waitForInk(teacher.page, { item: ITEM, rect: [180, 240, 820, 280], color: 'red', min: 100 });
    return `receipt ${second.row.serial_no}: a student line (blue) and a teacher line (red) from yesterday, on a tablet and in the teacher's view opened from 제출함`;
  });

  await step('no page errors', async () => {
    const errors = h.pageErrors(stack);
    check(errors.length === 0, `${errors.length} uncaught error(s): ${errors.slice(0, 3).join(' | ')}`);
    const dialogs = stack.contexts.flatMap((entry) => entry.net.dialogs);
    check(dialogs.length === 0, `an unexpected dialog appeared: ${dialogs[0]}`);
    const consoleErrors = stack.contexts.flatMap((entry) => entry.net.consoleErrors);
    if (consoleErrors.length) note(`console errors (${consoleErrors.length}): ${oneLine(consoleErrors.slice(0, 3).join(' | '))}`);
    return `${stack.contexts.length} browser contexts, 0 uncaught errors, 0 dialogs, ${consoleErrors.length} console errors`;
  });

  await step('pretend Supabase answered every Supabase request', async () => {
    const sum = stack.supabase.summary();
    check(sum.refused === 0, `${sum.refused} request(s) carried a key the pretend server did not issue: ${JSON.stringify(stack.supabase.refused.slice(0, 2))}`);
    check(sum.unhandled === 0, `${sum.unhandled} request(s) asked for something the pretend server does not reproduce: ${JSON.stringify(stack.supabase.unhandled.slice(0, 2))}`);
    check(sum.unknownColumns === 0, `a request named a column the production tables do not have (that needs a migration): ${stack.supabase.unknownColumns[0]?.why}`);
    check(sum.crashes === 0, `the pretend server crashed on ${sum.crashes} request(s): ${stack.supabase.crashes[0]?.error}`);
    check((sum.byRole.service || 0) > 0 && (sum.byCaller.browser || 0) > 0, 'the Worker or the browser never reached the pretend server');
    fs.writeFileSync(path.join(stack.runDir, 'pretend-requests.json'), JSON.stringify({ summary: sum, requests: stack.supabase.requests }, null, 2));
    return `${sum.total} requests: Worker ${sum.byCaller.worker || 0}, browser ${sum.byCaller.browser || 0}, scripts ${sum.byCaller.script || 0}; refused 0, not reproduced 0, unknown columns 0`;
  });
} finally {
  if (stack) {
    supabaseCo = h.supabaseCoRequests(stack).length;
    if (failed) {
      for (const entry of stack.contexts) {
        for (const [i, page] of entry.context.pages().entries()) {
          await h.shot(stack, page, `failed-${entry.label}-${i}`).catch(() => {});
        }
      }
      note(`screenshots of the moment it stopped: ${path.relative(process.cwd(), stack.shotsDir)}`);
      note(`Worker log: ${path.relative(process.cwd(), stack.wranglerLog)}`);
      const sum = stack.supabase.summary();
      if (sum.unhandled || sum.refused || sum.unknownColumns || sum.crashes) {
        const { unhandled, refused, unknownColumns, crashes } = stack.supabase;
        note(`pretend Supabase: ${oneLine(JSON.stringify({ unhandled: unhandled.slice(0, 3), refused: refused.slice(0, 3), unknownColumns: unknownColumns.slice(0, 3), crashes: crashes.slice(0, 1) }))}`);
      }
      const errors = h.pageErrors(stack);
      if (errors.length) note(`page errors: ${oneLine(errors.slice(0, 3).join(' | '))}`);
    }
  }
  await browser?.close().catch(() => {});
  const ports = stack ? Object.values(stack.ports) : [];
  const wranglerPid = stack?.wrangler?.pid;
  await stack?.stop().catch((err) => {
    failed = true;
    console.log(`FAIL local stack stopped ${oneLine(err?.message || err)}`);
  });
  if (stack && !failed) {
    await step('local stack stopped', async () => {
      const open = [];
      for (const port of ports) if (await portOpen(port)) open.push(port);
      check(open.length === 0, `still listening on ${open.join(', ')}`);
      let alive = false;
      try {
        process.kill(-wranglerPid, 0);
        alive = true;
      } catch {
        // the whole wrangler process group is gone
      }
      check(!alive, `wrangler (process group ${wranglerPid}) is still running`);
      return `nothing listens on ${ports.join(', ')}; wrangler and workerd are gone`;
    });
  }
}

if (supabaseCo >= 0) console.log(`supabase.co requests: ${supabaseCo}`);
if (!failed && supabaseCo === 0) {
  console.log('LOCAL STACK SCENARIO PASSED');
  process.exit(0);
}
process.exit(1);
