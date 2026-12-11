#!/usr/bin/env node
/**
 * Sheet browser checks (SHEET-CONTRACT.md §7.2 checks 1–8), end to end in real browsers on the local stack,
 * with zero production contact:
 *   node tests/e2e/local-sheet.mjs     (from the repository root; builds, starts the stack, runs 1–8, stops)
 *
 * Output contract (verified by .unlazy/baeum-sheet-20261211/checks/local-sheet.mjs):
 *   - One line per check: `PASS check N ...` or `FAIL check N ...` (N = 1..8)
 *   - Optional `NOTE ...` lines for environment/diagnostic detail
 *   - `supabase.co requests: <n>`
 *   - `LOCAL SHEET CHECKS PASSED` only when checks 1–8 and post-checks all pass with 0 supabase.co requests
 *
 * Screenshots are written to .unlazy/baeum-sheet-20261211/reports/leaf-1.2.6-shots/ (override with
 * SHEET_SHOTS_DIR). The pre-wave-2 pixel baseline for check 4 lives at tests/e2e/baselines/old-ink-pad.png.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, proveIsolation } from '../../scripts/local-stack/stack.mjs';
import * as h from './local-helpers.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.join(THIS_DIR, 'baselines');
const BASELINE_PNG = path.join(BASELINE_DIR, 'old-ink-pad.png');
const BASELINE_JSON = path.join(BASELINE_DIR, 'old-ink-pad.json');
const SHOTS_DIR =
  process.env.SHEET_SHOTS_DIR ||
  path.resolve(REPO_ROOT, '../baeum-receipt/.unlazy/baeum-sheet-20261211/reports/leaf-1.2.6-shots');

const ITEM = 'reconstructed';
const TARGET_CHOICE_INDEX = '2'; // ③ (0-indexed data-sheet-choice)
const STEM_PHRASE = '만족시킬'; // appears once in the seeded variant stem, nowhere else on the receipt
const STEM_PHRASE_2 = '그림과';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 500);
const note = (line) => console.log(`NOTE ${line}`);
const round2 = (n) => Math.round(n * 100) / 100;

function assert(condition, message) {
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

/** Compares every part and choice unit box across labeled viewers; returns `{ maxDelta, worst, missing }`. */
function compareUnitBoxes(viewers) {
  const [refName, refData] = viewers[0];
  const partKeys = Object.keys(refData.parts).sort();
  const choiceKeys = Object.keys(refData.choices).sort();
  const missing = [];
  let maxDelta = 0;
  let worst = '';

  const diffBox = (label, a, b) => {
    for (const k of ['x', 'y', 'w', 'h']) {
      const d = Math.abs(a[k] - b[k]);
      if (d > maxDelta) {
        maxDelta = d;
        worst = `${label}.${k} (${round2(a[k])} vs ${round2(b[k])}, Δ=${round2(d)})`;
      }
    }
  };

  for (const [name, data] of viewers.slice(1)) {
    for (const k of partKeys) {
      if (!data.parts[k]?.unit) missing.push(`${name}: missing data-sheet-part="${k}"`);
      else diffBox(`${refName}↔${name} part:${k}`, refData.parts[k].unit, data.parts[k].unit);
    }
    for (const k of choiceKeys) {
      if (!data.choices[k]?.unit) missing.push(`${name}: missing data-sheet-choice="${k}"`);
      else diffBox(`${refName}↔${name} choice:${k}`, refData.choices[k].unit, data.choices[k].unit);
    }
  }
  return { maxDelta, worst, missing, partKeys, choiceKeys };
}

/** Builds an oval loop of points in paper units surrounding a unit box `{ x, y, w, h, cx, cy }`. */
function loopAroundBox(box, totalPages = 3) {
  const padX = Math.max(14, box.w * 0.16);
  const padY = Math.max(12, box.h * 0.18);
  const rx = box.w / 2 + padX;
  const ry = box.h / 2 + padY;
  const maxY = h.PAPER.pageHeight * totalPages - 10;
  const pts = [];
  const segments = 12;
  for (let i = 0; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const x = Math.max(10, Math.min(h.PAPER.width - 10, Math.round((box.cx + rx * Math.cos(a)) * 10) / 10));
    const y = Math.max(10, Math.min(maxY, Math.round((box.cy + ry * Math.sin(a)) * 10) / 10));
    pts.push([x, y]);
  }
  return pts;
}

function strokeBounds(points) {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

function rectErrorPx(actual, expected) {
  return Math.max(
    Math.abs(actual.left - expected.left),
    Math.abs(actual.top - expected.top),
    Math.abs(actual.width - expected.width),
    Math.abs(actual.height - expected.height),
  );
}

const results = new Map();
let infraFailed = false;

async function runCheck(num, title, fn) {
  try {
    const detail = await fn();
    results.set(num, true);
    console.log(`PASS check ${num} (${title})${detail ? ` — ${detail}` : ''}`);
    return true;
  } catch (err) {
    results.set(num, false);
    console.log(`FAIL check ${num} (${title}) — ${oneLine(err?.message || err)}`);
    return false;
  }
}

let stack = null;
let browser = null;
let webkitHandle = null;
let supabaseCo = -1;

// Shared state populated in setup and Check 1–2 for Checks 3, 6, 7, 8.
let seeded = null;
let teacher = null;
let receipt = null;
let sheetRecord = null;
let studentPhone = null;
let studentTablet = null;
let studentDesktop = null;
let studentWebKit = null;
let phoneParts = null;
let choice2UnitRef = null;
let loopStrokeBox = null;

try {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  // Boot local stack and prove production isolation.
  stack = await h.startStack({ log: (line) => /waiting|trying again/.test(line) && note(line) });
  const iso = await proveIsolation(stack);
  note(
    `local stack ready: ${stack.origin} (pretend Supabase ${stack.supabaseUrl}, ${stack.clientBuild.reused ? 'build reused' : `built in ${stack.clientBuild.seconds} s`}, env ${iso.health.env})`,
  );

  browser = await h.launchBrowser();
  webkitHandle = await h.launchWebKit().catch((err) => {
    note(`WebKit launch skipped (${oneLine(err?.message || err)})`);
    return null;
  });
  if (webkitHandle) note(`WebKit available: ${webkitHandle.executablePath}`);
  else note('WebKit build not present on this machine; Check 1 runs on Chrome only');

  // Seed case, sign in teacher, issue the R receipt via the real UI flow.
  seeded = h.seedCase(stack);
  teacher = await h.signInTeacher(stack, browser, { ...h.DEVICES.desktop, label: 'teacher', outside: 'block' });
  await h.openTeacherApp(stack, teacher);
  await h.openCase(teacher.page, seeded);
  receipt = await h.issueReceipt(stack, teacher.page);
  note(`issued R receipt ${receipt.row.serial_no} (${receipt.shareUrl})`);

  /* ---------------------------------------------------------------- check 1: same item, same place */
  const check1Ok = await runCheck(1, 'same item, same place', async () => {
    // Student on phone (390×844, touch, DPR 3, outside: 'block' proves sheet font comes from 'self').
    studentPhone = await h.newStudentContext(stack, browser, { ...h.DEVICES.phone, label: 'student-phone', outside: 'block' });
    await h.openStudentReceipt(studentPhone.page, receipt.shareUrl, { item: ITEM });
    phoneParts = await h.waitForSheet(studentPhone.page, { item: ITEM });

    // Student on tablet (820×1180) and desktop (1366×768).
    studentTablet = await h.newStudentContext(stack, browser, { ...h.DEVICES.tablet, label: 'student-tablet', outside: 'block' });
    await h.openStudentReceipt(studentTablet.page, receipt.shareUrl, { item: ITEM });
    const tabletParts = await h.waitForSheet(studentTablet.page, { item: ITEM });

    studentDesktop = await h.newStudentContext(stack, browser, { ...h.DEVICES.desktop1366, label: 'student-desktop-1366', outside: 'block' });
    await h.openStudentReceipt(studentDesktop.page, receipt.shareUrl, { item: ITEM });
    const desktopParts = await h.waitForSheet(studentDesktop.page, { item: ITEM });

    // Teacher live view.
    await h.openTeacherLive(teacher.page, receipt);
    const teacherParts = await h.waitForSheet(teacher.page, { item: ITEM });

    // Optional WebKit student check (phone viewport) against Chrome teacher.
    const viewers = [
      ['phone', phoneParts],
      ['tablet', tabletParts],
      ['desktop1366', desktopParts],
      ['teacher', teacherParts],
    ];
    if (webkitHandle) {
      studentWebKit = await h.newStudentContext(stack, webkitHandle.browser, { ...h.DEVICES.phone, label: 'student-webkit', outside: 'block' });
      await h.openStudentReceipt(studentWebKit.page, receipt.shareUrl, { item: ITEM });
      const webkitParts = await h.waitForSheet(studentWebKit.page, { item: ITEM });
      viewers.push(['webkit-phone', webkitParts]);
    }

    // Room must hold the frozen sheet record with layout.h.
    const ws = await h.readWorkspace(stack, teacher.session, receipt.id);
    sheetRecord = ws.state.sheets?.[ITEM] ?? null;
    assert(sheetRecord && sheetRecord.v === 1 && typeof sheetRecord.layout?.h === 'number', 'room workspace holds no v1 sheet record');

    // No duplicate exam item and no 「문제 보기」 dock on the student sheet page (contract 5.1).
    const dupDock = await studentPhone.page.locator(h.SELECTORS.problemDock(ITEM)).count();
    assert(dupDock === 0, `student sheet pad still renders 「문제 보기」 dock (${dupDock})`);

    // Required parts and 5 choices must exist.
    for (const requiredPart of ['head', 'stem', 'box', 'fig', 'choices', 'work']) {
      assert(Boolean(phoneParts.parts[requiredPart]?.unit), `missing data-sheet-part="${requiredPart}" on phone`);
    }
    assert(Object.keys(phoneParts.choices).length === 5, `expected 5 data-sheet-choice entries, got ${Object.keys(phoneParts.choices).length}`);

    // Per-viewer invariants: fit-count === 0, DOM height equals layout.h within 1.
    const heightNotes = [];
    for (const [name, data] of viewers) {
      assert(data.fitCount === 0, `${name}: data-sheet-fit-count is ${data.fitCount}, expected 0`);
      assert(data.fittedCount === 0, `${name}: ${data.fittedCount} line(s) marked data-sheet-fitted`);
      const hDiff = Math.abs(data.domHeightUnits - sheetRecord.layout.h);
      assert(hDiff <= 1, `${name}: DOM sheet height ${round2(data.domHeightUnits)} differs from layout.h ${sheetRecord.layout.h} by ${round2(hDiff)} (> 1)`);
      heightNotes.push(`${name}=${round2(data.domHeightUnits)}`);
    }

    // Cross-device box equality within 2 units.
    const cmp = compareUnitBoxes(viewers);
    assert(cmp.missing.length === 0, cmp.missing.slice(0, 3).join('; '));
    assert(cmp.maxDelta <= 2, `box shift ${round2(cmp.maxDelta)} units (> 2): ${cmp.worst}`);

    // Verify bundled serif font came from app origin under outside: 'block'.
    const fontInfo = await h.checkSheetFontLocal(studentPhone.page, stack.origin);
    assert(fontInfo.loadedFaceCount > 0 && fontInfo.fontCheck, `BaeumSheetSerif1 did not load locally (${JSON.stringify(fontInfo)})`);
    assert(fontInfo.localFontResources > 0 && fontInfo.externalFontResources.length === 0, `sheet font loaded outside app origin (${JSON.stringify(fontInfo)})`);

    choice2UnitRef = phoneParts.choices[TARGET_CHOICE_INDEX].unit;

    // Driver screenshots (phone, tablet, desktop 1366).
    await h.showPaper(studentPhone.page, { item: ITEM, point: [500, Math.min(sheetRecord.layout.h / 2, 420)] });
    await h.shotTo(path.join(SHOTS_DIR, 'check1-student-phone.png'), studentPhone.page);
    await h.showPaper(studentTablet.page, { item: ITEM, point: [500, Math.min(sheetRecord.layout.h / 2, 520)] });
    await h.shotTo(path.join(SHOTS_DIR, 'check1-student-tablet.png'), studentTablet.page);
    await h.showPaper(studentDesktop.page, { item: ITEM, point: [500, Math.min(sheetRecord.layout.h / 2, 420)] });
    await h.shotTo(path.join(SHOTS_DIR, 'check1-student-desktop-1366.png'), studentDesktop.page);

    return `${viewers.map(([n]) => n).join('/')} max box Δ=${round2(cmp.maxDelta)}u (≤2), fitCount=0, layout.h=${sheetRecord.layout.h} (${heightNotes.join(', ')}), local font faces=${fontInfo.loadedFaceCount} (${fontInfo.localFontResources} woff2 from self)`;
  });

  /* ---------------------------------------------------------------- check 2: same stroke on the same choice */
  const check2Ok = await runCheck(2, 'same stroke on the same choice', async () => {
    assert(check1Ok && choice2UnitRef && phoneParts, 'depends on check 1 sheet');
    const loopPts = loopAroundBox(choice2UnitRef, phoneParts.view.pages);
    await h.drawStroke(studentPhone.page, { item: ITEM, points: loopPts, steps: 4 });

    const strokes = await until(
      async () => (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items[ITEM]?.strokes ?? [],
      (list) => list.some((s) => s.author === 'student' && s.points.length >= 6),
      'student loop stroke did not reach the room',
    );
    const loopStroke = strokes.find((s) => s.author === 'student');
    loopStrokeBox = strokeBounds(loopStroke.points);
    const loopInkRect = [loopStrokeBox.minX - 10, loopStrokeBox.minY - 10, loopStrokeBox.maxX + 10, loopStrokeBox.maxY + 10];

    // Teacher live view: stroke box contains centre of choice ③ and ink renders on canvas.
    const teacherParts = await h.readSheetParts(teacher.page, { item: ITEM });
    const tc2 = teacherParts.choices[TARGET_CHOICE_INDEX]?.unit;
    assert(tc2, 'teacher live view missing data-sheet-choice="2"');
    const inLive =
      loopStrokeBox.minX <= tc2.cx && tc2.cx <= loopStrokeBox.maxX && loopStrokeBox.minY <= tc2.cy && tc2.cy <= loopStrokeBox.maxY;
    assert(
      inLive,
      `teacher live choice ③ centre (${round2(tc2.cx)}, ${round2(tc2.cy)}) is outside stroke box [${round2(loopStrokeBox.minX)}..${round2(loopStrokeBox.maxX)}, ${round2(loopStrokeBox.minY)}..${round2(loopStrokeBox.maxY)}]`,
    );
    const liveInk = await h.waitForInk(teacher.page, { item: ITEM, rect: loopInkRect, color: 'dark', min: 30 });

    await h.showPaper(studentPhone.page, { item: ITEM, point: [choice2UnitRef.cx, choice2UnitRef.cy] });
    await h.shotTo(path.join(SHOTS_DIR, 'check2-student-phone-loop.png'), studentPhone.page);
    await h.showPaper(teacher.page, { item: ITEM, point: [tc2.cx, tc2.cy] });
    await h.shotTo(path.join(SHOTS_DIR, 'check2-teacher-live-loop.png'), teacher.page);

    // Teacher replay mode: stroke box contains centre of choice ③ and ink renders on replay canvas (blue when author-colored, or dark).
    await h.switchTeacherLiveMode(teacher.page, 'replay', { item: ITEM });
    const replayParts = await h.waitForSheet(teacher.page, { item: ITEM });
    const rc2 = replayParts.choices[TARGET_CHOICE_INDEX]?.unit;
    assert(rc2, 'teacher replay missing data-sheet-choice="2"');
    const inReplay =
      loopStrokeBox.minX <= rc2.cx && rc2.cx <= loopStrokeBox.maxX && loopStrokeBox.minY <= rc2.cy && rc2.cy <= loopStrokeBox.maxY;
    assert(
      inReplay,
      `replay choice ③ centre (${round2(rc2.cx)}, ${round2(rc2.cy)}) is outside stroke box [${round2(loopStrokeBox.minX)}..${round2(loopStrokeBox.maxX)}, ${round2(loopStrokeBox.minY)}..${round2(loopStrokeBox.maxY)}]`,
    );
    const replayInk = await until(
      () => h.inkAt(teacher.page, { item: ITEM, rect: loopInkRect }),
      (c) => Boolean(c) && c.blue + c.dark >= 30,
      'loop stroke ink did not appear on replay canvas',
    );
    await h.showPaper(teacher.page, { item: ITEM, point: [rc2.cx, rc2.cy] });
    await h.shotTo(path.join(SHOTS_DIR, 'check2-teacher-replay-loop.png'), teacher.page);
    await h.switchTeacherLiveMode(teacher.page, 'live', { item: ITEM });

    return `choice ③ centre (${round2(tc2.cx)}, ${round2(tc2.cy)}) inside stroke [${round2(loopStrokeBox.minX)}..${round2(loopStrokeBox.maxX)}, ${round2(loopStrokeBox.minY)}..${round2(loopStrokeBox.maxY)}]; live ink=${liveInk.dark}px, replay ink=${replayInk.blue}b+${replayInk.dark}d`;
  });

  /* ---------------------------------------------------------------- check 3: zoom, pan, pages, fullscreen */
  await runCheck(3, 'zoom, pan, pages, fullscreen', async () => {
    assert(check2Ok && choice2UnitRef && loopStrokeBox, 'depends on check 2 stroke and choice box');
    const loopUnitBox = {
      x: loopStrokeBox.minX - 8,
      y: loopStrokeBox.minY - 8,
      w: loopStrokeBox.maxX - loopStrokeBox.minX + 16,
      h: loopStrokeBox.maxY - loopStrokeBox.minY + 16,
    };

    const verifyState = async (stage) => {
      const parts = await h.readSheetParts(studentPhone.page, { item: ITEM });
      assert(parts?.choices?.[TARGET_CHOICE_INDEX]?.screen, `${stage}: missing choice ③`);
      const actual = parts.choices[TARGET_CHOICE_INDEX].screen;
      const expected = h.unitBoxToScreenRect(choice2UnitRef, parts.view);
      const errPx = rectErrorPx(actual, expected);
      assert(
        errPx <= 1,
        `${stage}: choice ③ screen rect off by ${round2(errPx)} px (actual ${JSON.stringify(actual)} vs expected ${JSON.stringify(expected)})`,
      );
      const loopScreen = h.unitBoxToScreenRect(loopUnitBox, parts.view);
      const ink = await h.inkInViewportRect(studentPhone.page, { item: ITEM, rect: loopScreen });
      assert(ink && !ink.clipped && ink.dark >= 30, `${stage}: stroke ink missing inside computed rect (${JSON.stringify(ink)})`);
      return { errPx: round2(errPx), inkDark: ink.dark, view: parts.view };
    };

    try {
      // 3a. Zoom to 150% via the pad's + button.
      await h.zoomPadTo(studentPhone.page, { item: ITEM, target: 150 });
      const at150 = await verifyState('zoom 150%');
      await h.shotTo(path.join(SHOTS_DIR, 'check3-zoom-150.png'), studentPhone.page);

      // 3b. Pan with hand tool while zoomed at 150%.
      const dx = at150.view.panX < -50 ? 40 : -40;
      const dy = at150.view.panY < -50 ? 40 : -40;
      const panned = await h.panPad(studentPhone.page, { item: ITEM, dx, dy });
      const panDist = Math.hypot(panned.after.panX - panned.before.panX, panned.after.panY - panned.before.panY);
      assert(panDist >= 15, `pan did not move view (Δpan=${round2(panDist)} px)`);
      const atPan = await verifyState('after pan');
      await h.shotTo(path.join(SHOTS_DIR, 'check3-zoom-150-panned.png'), studentPhone.page);

      // 3c. Add a page via 「종이 추가」.
      const pagesBefore = atPan.view.pages;
      const pagesAfter = await h.addPadPage(studentPhone.page, { item: ITEM });
      assert(pagesAfter === pagesBefore + 1, `expected ${pagesBefore + 1} pages, got ${pagesAfter}`);
      const atAdded = await verifyState('after 종이 추가');

      // 3d. Enter fullscreen.
      const fsView = await h.enterPadFullscreen(studentPhone.page, { item: ITEM });
      assert(fsView.fullscreen === 'native' || fsView.fullscreen === 'fallback', `pad did not enter fullscreen (${fsView.fullscreen})`);
      const atFs = await verifyState('fullscreen');
      await h.shotTo(path.join(SHOTS_DIR, 'check3-fullscreen.png'), studentPhone.page);

      return `150% err=${at150.errPx}px(ink=${at150.inkDark}), pan Δ=${round2(panDist)}px err=${atPan.errPx}px(ink=${atPan.inkDark}), pages ${pagesBefore}→${pagesAfter} err=${atAdded.errPx}px, fs(${fsView.fullscreen}) err=${atFs.errPx}px(ink=${atFs.inkDark})`;
    } finally {
      // Restore inline 100% view so Checks 6 & 7 run on a clean inline pad.
      const cur = await h.readPadView(studentPhone.page, { item: ITEM }).catch(() => null);
      if (cur?.fullscreen) await h.exitPadFullscreen(studentPhone.page, { item: ITEM }).catch(() => {});
      await h.zoomPadTo(studentPhone.page, { item: ITEM, target: 100 }).catch(() => {});
      await h.selectPadTool(studentPhone.page, { item: ITEM, tool: 'pen' }).catch(() => {});
    }
  });

  /* ---------------------------------------------------------------- check 4: old pad unchanged */
  await runCheck(4, 'old pad unchanged (pixel-for-pixel baseline)', async () => {
    assert(fs.existsSync(BASELINE_PNG) && fs.existsSync(BASELINE_JSON), `missing baseline files under ${BASELINE_DIR}`);
    const baselineBuf = fs.readFileSync(BASELINE_PNG);
    const baselineMeta = JSON.parse(fs.readFileSync(BASELINE_JSON, 'utf8'));
    const sc = h.OLD_INK_BASELINE_SCENARIO;

    const oldReceipt = await h.issueReceiptByApi(stack, teacher.session, { studentLabel: sc.studentLabel });
    await h.seedOldInk(stack, teacher.session, {
      receipt: oldReceipt,
      item: sc.item,
      strokes: sc.strokes.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) })),
      pages: sc.pages,
    });
    const oldStudent = await h.newStudentContext(stack, browser, { ...sc.contextOptions, label: 'check4-old-pad' });
    try {
      await h.openStudentReceipt(oldStudent.page, oldReceipt.shareUrl, { item: sc.item });
      await h.waitForInk(oldStudent.page, { item: sc.item, rect: [160, 140, 740, 240], color: 'dark', min: 80 });
      await h.waitForInk(oldStudent.page, { item: sc.item, rect: [180, 300, 820, 400], color: 'blue', min: 80 });
      await h.waitForInk(oldStudent.page, { item: sc.item, rect: [200, 420, 800, 460], color: 'red', min: 80 });

      const hasSheet = (await oldStudent.page.locator(h.SELECTORS.sheetPad(sc.item)).count()) > 0;
      assert(!hasSheet, 'old-ink pad unexpectedly rendered data-sheet');
      const wsOld = await h.readWorkspace(stack, teacher.session, oldReceipt.id);
      assert(!wsOld.state.sheets?.[sc.item], 'room unexpectedly attached a sheet to an old-ink note');
      assert(!(wsOld.state.sheetOpen || []).includes(sc.item), 'room left an old-ink note in sheetOpen');

      // Receipt still shows the exam item and the 「문제 보기」 collapsible header.
      const dock = oldStudent.page.locator(h.SELECTORS.problemDock(sc.item)).first();
      assert((await dock.count()) === 1, 'old-ink pad is missing the 「문제 보기」 dock');
      const dockText = await dock.textContent();
      assert(/문제 보기/.test(String(dockText || '')), `expected 「문제 보기」 in dock, saw "${oneLine(dockText)}"`);
      const receiptStemVisible = await oldStudent.page.locator('.exam-item').getByText(STEM_PHRASE).first().isVisible().catch(() => false);
      assert(receiptStemVisible, 'old-ink receipt no longer renders the exam item above the pad');

      const current = await h.captureCanvasPng(oldStudent.page, { item: sc.item });
      const cmp = await h.comparePngExact(oldStudent.page, baselineBuf, current.buffer);
      assert(
        cmp.equal,
        `old-ink canvas pixels differ from ${baselineMeta.commit} baseline: ${cmp.diffPixels} diff pixels (max Δ=${cmp.maxChannelDiff}), ${cmp.widthA}×${cmp.heightA} vs ${cmp.widthB}×${cmp.heightB}`,
      );
      await h.shotTo(path.join(SHOTS_DIR, 'check4-old-pad.png'), oldStudent.page);
      return `no data-sheet, item + 「문제 보기」 intact, canvas ${current.width}×${current.height}@${current.dpr}x equals ${baselineMeta.commit} baseline (0 diff pixels)`;
    } finally {
      await oldStudent.context.close().catch(() => {});
    }
  });

  /* ---------------------------------------------------------------- check 5: decided once */
  await runCheck(5, 'decided once (race + raw socket without sv)', async () => {
    const subErrors = [];
    let raceSummary = '';
    let rawFirstSummary = '';

    // 5b. A raw socket writes without `sv` FIRST on a fresh open note → stays blank in both browser contexts.
    // Run 5b first so it is always verified independently of whether the sheet UI is wired up.
    {
      const r5b = await h.issueReceiptByApi(stack, teacher.session, { studentLabel: '5b번' });
      const rawFirst = await h.connectRawLiveSocket(stack, { role: 'student', shareToken: r5b.shareToken });
      let blankA = null;
      let blankB = null;
      try {
        assert((rawFirst.hello.state?.sheetOpen || []).includes(ITEM), '5b: fresh receipt note was not sheetOpen in hello');
        const firstCid = rawFirst.sendOpWithoutSv({
          kind: 'add',
          item: ITEM,
          stroke: h.inkStroke({ points: [[220, 260], [720, 260]], color: '#1971c2' }),
        });
        await rawFirst.waitFor((m) => m.t === 'op' && m.cid === firstCid, 6_000);
        const closedMsg = await rawFirst.waitFor((m) => m.t === 'sheet' && m.item === ITEM && m.sheet === null && m.reason === 'closed', 6_000);
        assert(closedMsg.reason === 'closed', '5b: room did not broadcast sheet:closed after first raw op');
        const wsClosed = await h.readWorkspace(stack, teacher.session, r5b.id);
        assert(!wsClosed.state.sheets?.[ITEM] && !(wsClosed.state.sheetOpen || []).includes(ITEM), '5b: first raw op without sv did not close the note for sheets');

        blankA = await h.newStudentContext(stack, browser, { ...h.DEVICES.phone, label: 'check5-blank-a', outside: 'block' });
        blankB = await h.newStudentContext(stack, browser, { ...h.DEVICES.desktop1366, label: 'check5-blank-b', outside: 'block' });
        await Promise.all([
          h.openStudentReceipt(blankA.page, r5b.shareUrl, { item: ITEM }),
          h.openStudentReceipt(blankB.page, r5b.shareUrl, { item: ITEM }),
        ]);
        await Promise.all([
          h.waitForInk(blankA.page, { item: ITEM, rect: [200, 240, 740, 280], color: 'blue', min: 40 }),
          h.waitForInk(blankB.page, { item: ITEM, rect: [200, 240, 740, 280], color: 'blue', min: 40 }),
        ]);
        await sleep(1_000);
        assert((await blankA.page.locator(h.SELECTORS.sheetPad(ITEM)).count()) === 0, '5b: blankA unexpectedly turned into a sheet pad');
        assert((await blankB.page.locator(h.SELECTORS.sheetPad(ITEM)).count()) === 0, '5b: blankB unexpectedly turned into a sheet pad');
        const wsFinal = await h.readWorkspace(stack, teacher.session, r5b.id);
        assert(!wsFinal.state.sheets?.[ITEM], '5b: room attached a sheet after raw first write');
        rawFirstSummary = 'raw-first op closed note (sheet:closed) and both contexts stayed blank';
      } catch (err) {
        subErrors.push(oneLine(err?.message || err));
      } finally {
        await rawFirst.close().catch(() => {});
        await blankA?.context.close().catch(() => {});
        await blankB?.context.close().catch(() => {});
      }
    }

    // 5a. Two browser contexts open a brand-new note at the exact same moment and converge on the same sheet hash.
    {
      const r5a = await h.issueReceiptByApi(stack, teacher.session, { studentLabel: '5a번' });
      const raceA = await h.newStudentContext(stack, browser, { ...h.DEVICES.phone, label: 'check5-race-a', outside: 'block' });
      const raceB = await h.newStudentContext(stack, browser, { ...h.DEVICES.desktop1366, label: 'check5-race-b', outside: 'block' });
      let rawOnSheet = null;
      try {
        await Promise.all([
          h.openStudentReceipt(raceA.page, r5a.shareUrl, { item: ITEM }),
          h.openStudentReceipt(raceB.page, r5a.shareUrl, { item: ITEM }),
        ]);
        const [partsA, partsB] = await Promise.all([
          h.waitForSheet(raceA.page, { item: ITEM }),
          h.waitForSheet(raceB.page, { item: ITEM }),
        ]);
        const wsA = await h.readWorkspace(stack, teacher.session, r5a.id);
        const sheetA = wsA.state.sheets?.[ITEM];
        assert(sheetA && /^[0-9a-f]{16}$/.test(sheetA.hash), `5a: race note has no valid sheet hash (${JSON.stringify(sheetA?.hash)})`);
        assert(Math.abs(partsA.domHeightUnits - sheetA.layout.h) <= 1 && Math.abs(partsB.domHeightUnits - sheetA.layout.h) <= 1, '5a: racing contexts disagree on sheet height');
        const raceCmp = compareUnitBoxes([['raceA', partsA], ['raceB', partsB]]);
        assert(raceCmp.missing.length === 0 && raceCmp.maxDelta <= 2, `5a: racing contexts differ by ${round2(raceCmp.maxDelta)}u (${raceCmp.worst})`);

        // An op without `sv` against a note that already has a sheet must be rejected with `reload`.
        rawOnSheet = await h.connectRawLiveSocket(stack, { role: 'student', shareToken: r5a.shareToken });
        const badCid = rawOnSheet.sendOpWithoutSv({
          kind: 'add',
          item: ITEM,
          stroke: h.inkStroke({ points: [[200, 200], [400, 200]], color: '#1971c2' }),
        });
        const rejected = await rawOnSheet.waitFor((m) => m.t === 'reject' && m.cid === badCid, 6_000);
        assert(rejected.reason === 'reload', `5a: expected reject reason "reload", got "${rejected.reason}"`);
        const errMsg = await rawOnSheet.waitFor((m) => m.t === 'error' && m.reason === 'reload', 6_000);
        assert(errMsg.reason === 'reload', '5a: room did not follow reload reject with error:reload');
        const afterReject = await h.readWorkspace(stack, teacher.session, r5a.id);
        assert((afterReject.state.items[ITEM]?.strokes?.length ?? 0) === 0, '5a: rejected op without sv mutated room strokes');
        raceSummary = `race converged on hash ${sheetA.hash} (Δ=${round2(raceCmp.maxDelta)}u); op without sv rejected (reload)`;
      } catch (err) {
        subErrors.push(oneLine(err?.message || err));
      } finally {
        await rawOnSheet?.close().catch(() => {});
        await raceA.context.close().catch(() => {});
        await raceB.context.close().catch(() => {});
      }
    }

    if (subErrors.length) {
      throw new Error(`${subErrors.join(' | ')}${rawFirstSummary ? ` (ok: ${rawFirstSummary})` : ''}`);
    }
    return `${raceSummary}; ${rawFirstSummary}`;
  });

  /* ---------------------------------------------------------------- check 6: PNG export */
  await runCheck(6, 'PNG export (stem + pen stroke)', async () => {
    assert(check2Ok && sheetRecord && phoneParts, 'depends on check 2 sheet and stroke');
    // Have the teacher draw a red pen stroke in the working room below the item so pen-coloured pixels are unambiguous.
    const workY = sheetRecord.layout.h + 150;
    const teacherStrokePts = [
      [260, workY],
      [740, workY],
    ];
    const workRect = [240, workY - 30, 760, workY + 30];
    await h.drawStroke(teacher.page, { item: ITEM, points: teacherStrokePts });
    await h.waitForInk(studentPhone.page, { item: ITEM, rect: workRect, color: 'red', min: 30 });

    const outPath = path.join(SHOTS_DIR, 'check6-exported.png');
    const dl = await h.downloadSheetPng(studentPhone.page, { item: ITEM, saveTo: outPath });
    const magic = dl.buffer.subarray(0, 8).toString('hex');
    assert(magic === '89504e470d0a1a0a', `downloaded file is not a PNG (magic ${magic})`);
    assert(/\.png$/i.test(dl.suggestedFilename), `unexpected filename "${dl.suggestedFilename}"`);

    const stem = phoneParts.parts.stem.unit;
    const stemRect = [stem.x, stem.y, stem.x2, stem.y2];
    const loopRect = [loopStrokeBox.minX - 10, loopStrokeBox.minY - 10, loopStrokeBox.maxX + 10, loopStrokeBox.maxY + 10];
    const analysis = await h.analyzePngPaperRects(studentPhone.page, dl.buffer, {
      stem: stemRect,
      choiceLoop: loopRect,
      workStroke: workRect,
    });
    assert(analysis.width >= 800 && analysis.height >= Math.floor(sheetRecord.layout.h * analysis.scale), `exported PNG too small: ${analysis.width}×${analysis.height}`);
    assert(analysis.rects.stem.dark >= 50, `exported PNG has no dark stem text pixels (${JSON.stringify(analysis.rects.stem)})`);
    assert(analysis.rects.workStroke.red >= 30, `exported PNG has no red pen pixels in working room (${JSON.stringify(analysis.rects.workStroke)})`);
    assert(analysis.rects.choiceLoop.dark >= 30, `exported PNG has no dark stroke pixels around choice ③ (${JSON.stringify(analysis.rects.choiceLoop)})`);

    return `"${dl.suggestedFilename}" ${analysis.width}×${analysis.height} (scale ${round2(analysis.scale)}), stem dark=${analysis.rects.stem.dark}px, work red=${analysis.rects.workStroke.red}px, loop dark=${analysis.rects.choiceLoop.dark}px`;
  });

  /* ---------------------------------------------------------------- check 7: read once (accessibility tree) */
  await runCheck(7, 'read once (accessibility tree)', async () => {
    assert(check1Ok && studentPhone, 'depends on check 1 student page');
    const aria = await studentPhone.page.locator('body').ariaSnapshot();
    const count1 = (aria.match(new RegExp(STEM_PHRASE, 'g')) || []).length;
    const count2 = (aria.match(new RegExp(STEM_PHRASE_2, 'g')) || []).length;
    assert(count1 === 1, `stem phrase "${STEM_PHRASE}" appeared ${count1} times in accessibility tree (expected 1)`);
    assert(count2 === 1, `stem phrase "${STEM_PHRASE_2}" appeared ${count2} times in accessibility tree (expected 1)`);

    // Canvas exposed as img with its accessible label.
    const canvasImgMatch = /-\s+'?img\s+"[^"]*풀이 메모장 캔버스[^"]*"/.test(aria);
    assert(canvasImgMatch, 'accessibility tree is missing the pad canvas as an img with its label');
    const canvasImgs = await studentPhone.page.locator(h.SELECTORS.padSection(ITEM)).locator('canvas[role="img"][aria-label]').count();
    assert(canvasImgs === 1, `expected 1 canvas[role="img"][aria-label], found ${canvasImgs}`);

    // Five radios named 「1번」…「5번」 in the student pad answer bar (marksOnly).
    const padSection = studentPhone.page.locator(h.SELECTORS.padSection(ITEM)).first();
    for (let n = 1; n <= 5; n += 1) {
      const re = new RegExp(`-\\s+'?radio\\s+"${n}번"`);
      assert(re.test(aria), `accessibility tree missing radio "${n}번"`);
      const c = await padSection.getByRole('radio', { name: `${n}번`, exact: true }).count();
      assert(c === 1, `expected exactly 1 radio "${n}번" in pad section, found ${c}`);
    }
    return `stem phrases "${STEM_PHRASE}"/"${STEM_PHRASE_2}" once each, canvas img labelled, radios 1번–5번 present`;
  });

  /* ---------------------------------------------------------------- check 8: no overflow at 360 px */
  await runCheck(8, 'no horizontal overflow at 360 px', async () => {
    const narrow = await h.newStudentContext(stack, browser, { ...h.DEVICES.phone360, label: 'student-phone-360', outside: 'block' });
    try {
      await h.openStudentReceipt(narrow.page, receipt.shareUrl, { item: ITEM });
      const parts360 = await h.waitForSheet(narrow.page, { item: ITEM });
      const metrics = await narrow.page.evaluate(() => ({
        innerWidth: window.innerWidth,
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      }));
      assert(metrics.clientWidth === 360, `expected clientWidth 360, got ${metrics.clientWidth}`);
      assert(
        metrics.scrollWidth === metrics.clientWidth,
        `horizontal overflow at 360 px: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth} (body=${metrics.bodyScrollWidth})`,
      );
      await h.shotTo(path.join(SHOTS_DIR, 'check8-phone-360.png'), narrow.page);
      return `scrollWidth=${metrics.scrollWidth} === clientWidth=${metrics.clientWidth}, pad cssW=${round2(parts360.view.canvasRect.width)}px`;
    } finally {
      await narrow.context.close().catch(() => {});
    }
  });

  // Post-checks: page errors and pretend Supabase health.
  const errors = h.pageErrors(stack);
  if (errors.length) {
    infraFailed = true;
    console.log(`FAIL page errors — ${errors.length} uncaught error(s): ${oneLine(errors.slice(0, 3).join(' | '))}`);
  } else {
    note(`0 uncaught page errors across ${stack.contexts.length} browser contexts`);
  }
  const dialogs = stack.contexts.flatMap((entry) => entry.net.dialogs);
  if (dialogs.length) {
    infraFailed = true;
    console.log(`FAIL unexpected dialogs — ${oneLine(dialogs[0])}`);
  }
  const sum = stack.supabase.summary();
  if (sum.refused || sum.unhandled || sum.unknownColumns || sum.crashes) {
    infraFailed = true;
    console.log(
      `FAIL pretend Supabase — ${oneLine(JSON.stringify({ sum, refused: stack.supabase.refused.slice(0, 2), unhandled: stack.supabase.unhandled.slice(0, 2), unknownColumns: stack.supabase.unknownColumns.slice(0, 2), crashes: stack.supabase.crashes.slice(0, 1) }))}`,
    );
  } else {
    note(`pretend Supabase handled ${sum.total} requests cleanly (0 refused, 0 unhandled, 0 unknownColumns, 0 crashes)`);
  }
} catch (err) {
  infraFailed = true;
  console.log(`FAIL setup — ${oneLine(err?.message || err)}`);
} finally {
  if (stack) {
    supabaseCo = h.supabaseCoRequests(stack).length;
    const anyFailed = infraFailed || [1, 2, 3, 4, 5, 6, 7, 8].some((n) => results.get(n) !== true);
    if (anyFailed) {
      note(`Worker log: ${path.relative(process.cwd(), stack.wranglerLog)}`);
    }
  }
  await webkitHandle?.browser?.close().catch(() => {});
  await browser?.close().catch(() => {});
  const ports = stack ? Object.values(stack.ports) : [];
  const wranglerPid = stack?.wrangler?.pid;
  await stack?.stop().catch((err) => {
    infraFailed = true;
    console.log(`FAIL local stack stop — ${oneLine(err?.message || err)}`);
  });
  if (stack && !infraFailed) {
    const open = [];
    for (const port of ports) if (await portOpen(port)) open.push(port);
    let alive = false;
    try {
      process.kill(-wranglerPid, 0);
      alive = true;
    } catch {
      // gone
    }
    if (open.length || alive) {
      infraFailed = true;
      console.log(`FAIL local stack stop — open ports: [${open.join(', ')}], wrangler alive: ${alive}`);
    }
  }
}

for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
  if (!results.has(n)) console.log(`FAIL check ${n} — skipped due to earlier setup failure`);
}

if (supabaseCo >= 0) console.log(`supabase.co requests: ${supabaseCo}`);
const allPassed = !infraFailed && supabaseCo === 0 && [1, 2, 3, 4, 5, 6, 7, 8].every((n) => results.get(n) === true);
if (allPassed) {
  console.log('LOCAL SHEET CHECKS PASSED');
  process.exit(0);
}
process.exit(1);
