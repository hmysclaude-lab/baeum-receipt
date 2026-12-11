#!/usr/bin/env node
/**
 * 「문항 수정하기」 → 「바꾸기」, the ring with its hole, the redraw request and the original photo, in a real browser
 * on the local stack (scripts/local-stack), with no production contact:
 *   node tests/e2e/local-revise.mjs        (from the repository root; builds, starts the stack, runs, stops)
 *
 * The local Worker runs each job against a loopback provider. The fixture controls its replies and records
 * the provider requests while the app uses its ordinary authenticated job submission and recovery paths.
 *
 * Prints one line per step (`PASS <step>` or `FAIL <step> <reason>`), then `supabase.co requests: <n>`, and
 * `LOCAL REVISE CHECKS PASSED` only when every step passed and that number is 0. Exit code 0 or 1. Screenshots go
 * to .unlazy/baeum-sheet-20261211/reports/leaf-1.3-shots/.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { proveIsolation, REPO_ROOT } from '../../scripts/local-stack/stack.mjs';
import * as h from './local-helpers.mjs';
import { startAiFixture } from './local-ai-provider.mjs';

const SHOTS = path.join(REPO_ROOT, '.unlazy/baeum-sheet-20261211/reports/leaf-1.3-shots');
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

/* ------------------------------------------------------------------ the items */

const mod = (p) => import(pathToFileURL(path.join(REPO_ROOT, p)).href);
const { gateFigure } = await mod('src/lib/figure/gate.ts');
const { sceneSvg, svgDataUrl } = await mod('src/lib/figure/render.ts');

/** The user's screenshot: a big circle of radius r with a small circle of diameter r inside, both style "fill". */
function ringFigure(r) {
  const point = (name, rule, refs, values, mark = 'none', label = '') => ({ name, rule, refs, values, mark, label });
  const item = (type, refs, style = 'solid', text = '') => ({ type, refs, values: [], text, style });
  const spec = {
    schemaVersion: 'ati-figure/1',
    kind: 'geometry',
    caption: `반지름이 ${r} cm인 큰 원 안에 지름이 ${r} cm인 작은 원. 큰 원에서 작은 원을 뺀 부분이 색칠되어 있다`,
    axes: { xMin: 0, xMax: 0, yMin: 0, yMax: 0, xStep: 0, yStep: 0, xName: '', yName: '', equal: false, grid: false },
    points: [point('O', 'xy', [], [0, 0], 'dot', 'O'), point('A', 'polar', ['O'], [r, 90]), point('B', 'polar', ['O'], [r / 2, 0]), point('C', 'polar', ['O'], [r / 2, 180])],
    functions: [],
    items: [
      item('circle', ['O', 'A'], 'fill'),
      item('circle', ['O', 'B'], 'fill'),
      item('segment', ['O', 'A'], 'dashed'),
      item('segment', ['C', 'B'], 'dashed'),
      item('length', ['O', 'A'], 'solid', `${r} cm`),
      item('length', ['C', 'B'], 'solid', `${r} cm`),
    ],
    checks: [{ type: 'oncircle', refs: ['O', 'A'], values: [r] }],
  };
  const gated = gateFigure(structuredClone(spec));
  if (!gated.ok) throw new Error(`the ring fixture does not pass the gate: ${gated.errors.join(' | ')}`);
  return gated.spec;
}

const ringStem = (r, tail = '큰 원에서 작은 원을 제외한 색칠한 부분의 넓이는? (단, 원주율은 3.14이다.)') =>
  `그림과 같이 반지름이 ${r} cm인 큰 원 안에 지름이 ${r} cm인 작은 원이 있다. ${tail}`;
const choices = (values) => values.map((v, i) => ({ id: String(i + 1), text: String(v) }));

/** The item on the card: a numbers-only variant with the ring, ② already picked and a line on the practice pad. */
function ringItem() {
  return h.variantItem({
    id: crypto.randomUUID(),
    title: '큰 원에서 작은 원 뺀 넓이',
    conceptTag: '원의 넓이',
    difficulty: 'numbers',
    responseKind: 'multiple-choice',
    originalProblem: ringStem(10),
    prompt: ringStem(8),
    box: null,
    choices: choices([100.48, 125.6, 150.72, 175.84, 200.96]),
    answer: { choiceId: '3', canonical: '150.72', acceptable: [] },
    hint: '큰 원과 작은 원의 넓이를 각각 구해 봐요.',
    explanation: '큰 원의 넓이는 $8\\times8\\times3.14=200.96$, 작은 원의 넓이는 $4\\times4\\times3.14=50.24$이므로 색칠한 부분의 넓이는 $150.72$이다.',
    analysis: { strategy: '넓이의 차', commonMistake: '지름을 반지름으로 씀' },
    solutionSteps: ['큰 원의 넓이 $200.96$', '작은 원의 넓이 $50.24$', '차 $150.72$'],
    keptCondition: '두 원의 중심이 같다',
    checkExpr: '3.14*64-3.14*16',
    figure: ringFigure(8),
    points: 3,
    attempt: {
      value: '',
      selectedId: '2',
      checked: false,
      correct: null,
      selfVerdict: null,
      checkedAt: null,
      strokes: [{ id: 'old-ink-1', tool: 'pen', color: '#1f2937', width: 3, points: [{ x: 120, y: 120 }, { x: 260, y: 150 }, { x: 380, y: 130 }] }],
    },
  });
}

/** What the Worker would answer for 「숫자를 더 쉽게」: radius 6, the choices, the answer and the figure follow. */
function revisionSix(over = {}) {
  return {
    title: '큰 원에서 작은 원 뺀 넓이 (반지름 6)',
    conceptTag: '원의 넓이',
    difficulty: 'numbers',
    responseKind: 'multiple-choice',
    prompt: ringStem(6),
    box: null,
    choices: choices([56.52, 70.65, 84.78, 98.91, 113.04]),
    answer: { choiceId: '3', canonical: '84.78', acceptable: [] },
    hint: '큰 원과 작은 원의 넓이를 각각 구해 봐요.',
    explanation: '큰 원의 넓이는 $6\\times6\\times3.14=113.04$, 작은 원의 넓이는 $3\\times3\\times3.14=28.26$이므로 색칠한 부분의 넓이는 $84.78$이다.',
    analysis: { strategy: '넓이의 차', commonMistake: '지름을 반지름으로 씀' },
    solutionSteps: ['큰 원의 넓이 $113.04$', '작은 원의 넓이 $28.26$', '차 $84.78$'],
    keptCondition: '두 원의 중심이 같다',
    checkExpr: '3.14*36-3.14*9',
    figureText: '',
    figure: ringFigure(6),
    ...over,
  };
}

const META = { tier: 1, provider: 'anthropic', model: 'local-fixture' };

/* ------------------------------------------------------------------ evidence */

/** A screenshot into the leaf's shots folder (and its path, relative to the repository). */
async function save(page, name, options = {}) {
  const file = path.join(SHOTS, `${name}.png`);
  if (options.locator) {
    // Into the middle of the window first: the app's top bar is sticky and would cover an element at the top.
    await options.locator.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    await sleep(120);
    await options.locator.screenshot({ path: file });
  }
  else await page.screenshot({ path: file, fullPage: false });
  return path.relative(REPO_ROOT, file);
}

/**
 * A part of the page from the top of one element to the bottom of another, as one viewport screenshot (an element
 * taller than the window would be stitched with the sticky top bar in the middle).
 */
async function saveRegion(page, name, top, bottom) {
  const file = path.join(SHOTS, `${name}.png`);
  await top.evaluate((el) => {
    const bar = document.querySelector('header, .topbar, .app-topbar');
    const offset = (bar && getComputedStyle(bar).position === 'sticky' ? bar.getBoundingClientRect().height : 64) + 16;
    window.scrollBy({ top: el.getBoundingClientRect().top - offset, behavior: 'instant' });
  });
  await sleep(150);
  const a = await top.boundingBox();
  const b = await bottom.boundingBox();
  const viewport = page.viewportSize();
  const y = Math.max(0, a.y - 8);
  const height = Math.min(viewport.height - y, b.y + b.height + 8 - y);
  const x = Math.max(0, Math.min(a.x, b.x) - 8);
  await page.screenshot({ path: file, clip: { x, y, width: Math.min(viewport.width - x, Math.max(a.x + a.width, b.x + b.width) + 8 - x), height } });
  return path.relative(REPO_ROOT, file);
}

/**
 * Reads the pixels of a drawn ring off a screenshot: the share of shaded (the fill's grey), white and other pixels
 * inside the small circle, in the band between the circles, and outside the big circle. The geometry comes from
 * the SVG the page shows (its viewBox and the big circle's outline); the colours come from the screenshot only.
 */
async function ringPixels(page, img) {
  // In the middle of the window, and nothing on top of it there (the app's top bar is sticky).
  await img.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
  await sleep(150);
  const covered = await img.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const spots = [[0.5, 0.5], [0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92], [0.5, 0.05], [0.5, 0.95]];
    const ink = el.closest('.atx-pad-sheet')?.parentElement?.querySelector(':scope > canvas.atx-pad-canvas');
    return spots.filter(([fx, fy]) => {
      const top = document.elementFromPoint(r.left + fx * r.width, r.top + fy * r.height);
      return top !== el && !(ink && top === ink);
    }).length;
  });
  if (covered) throw new Error(`the figure is partly covered on screen (${covered} of 7 spots), its pixels cannot be read`);
  const geo = await img.evaluate((el) => {
    const src = el.getAttribute('src') || '';
    const b64 = src.startsWith('data:image/svg+xml;base64,') ? src.slice('data:image/svg+xml;base64,'.length) : '';
    if (!b64) return { error: `the figure is not an inline SVG (${src.slice(0, 40)})` };
    const bin = atob(b64);
    const text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const svg = doc.documentElement;
    const [x0, y0, w, hh] = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const fills = [...doc.querySelectorAll('path')].filter((p) => p.getAttribute('fill') === '#d9d9d9');
    if (!fills.length) return { error: 'no shaded region in the SVG' };
    const first = (fills[0].getAttribute('d') || '').split(/(?=M)/)[0];
    const nums = first.replace(/[MLZ]/g, ' ').trim().split(/[\s,]+/).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const R = pts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / pts.length;
    const box = el.getBoundingClientRect();
    return { viewBox: [x0, y0, w, hh], cx, cy, R, box: { x: box.x, y: box.y, width: box.width, height: box.height }, fillPaths: fills.length, subpaths: (fills[0].getAttribute('d') || '').split(/(?=M)/).length };
  });
  if (geo.error) throw new Error(geo.error);
  const { box, viewBox } = geo;
  // The printed sheet can round its image box to a different aspect ratio from the SVG.
  // Both renderers center and contain the drawing inside that box.
  const scale = Math.min(box.width / viewBox[2], box.height / viewBox[3]);
  const centre = {
    x: (box.width - viewBox[2] * scale) / 2 + (geo.cx - viewBox[0]) * scale,
    y: (box.height - viewBox[3] * scale) / 2 + (geo.cy - viewBox[1]) * scale,
  };
  const R = geo.R * scale;
  const shot = await page.screenshot({ clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
  const counts = await page.evaluate(
    async ({ png, centre, R }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const sx = width / Math.max(1, image.width);
      const r = R / 2; // the small circle's radius: its diameter is the big circle's radius
      const zones = { hole: { shaded: 0, white: 0, other: 0 }, band: { shaded: 0, white: 0, other: 0 }, outside: { shaded: 0, white: 0, other: 0 } };
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const d = Math.hypot(x / sx - centre.x, y / sx - centre.y);
          const zone = d < 0.85 * r ? 'hole' : d > 1.15 * r && d < 0.88 * R ? 'band' : d > 1.08 * R ? 'outside' : null;
          if (!zone) continue;
          const i = (y * width + x) * 4;
          const [cr, cg, cb] = [data[i], data[i + 1], data[i + 2]];
          const lo = Math.min(cr, cg, cb);
          const hi = Math.max(cr, cg, cb);
          if (lo >= 246) zones[zone].white += 1;
          else if (lo >= 205 && hi <= 240 && hi - lo <= 12) zones[zone].shaded += 1;
          else zones[zone].other += 1;
        }
      }
      const share = (z) => {
        const total = z.shaded + z.white + z.other || 1;
        return { shaded: z.shaded / total, white: z.white / total, total };
      };
      return { hole: share(zones.hole), band: share(zones.band), outside: share(zones.outside) };
    },
    { png: shot.toString('base64'), centre, R },
  );
  return { ...counts, geo };
}

function ringVerdict(px) {
  const pct = (v) => `${Math.round(v * 100)}%`;
  check(px.hole.total > 200 && px.band.total > 200, `too few pixels to judge (hole ${px.hole.total}, band ${px.band.total})`);
  check(px.hole.shaded < 0.02, `the small circle is shaded on screen (${pct(px.hole.shaded)} of its pixels are the fill's grey)`);
  check(px.hole.white > 0.8, `the small circle is not white (${pct(px.hole.white)} white)`);
  check(px.band.shaded > 0.75, `the band between the circles is not shaded (${pct(px.band.shaded)} grey)`);
  check(px.outside.shaded < 0.02, `something outside the big circle is shaded (${pct(px.outside.shaded)})`);
  return `inside the small circle ${pct(px.hole.white)} white and ${pct(px.hole.shaded)} grey, band ${pct(px.band.shaded)} grey, outside ${pct(px.outside.shaded)} grey`;
}

/** Nothing on the page is wider than the window, and the card does not scroll sideways. */
async function noOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const card = document.querySelector('article.variant-active-card');
    const head = card?.querySelector('.variant-card-head');
    const button = head?.querySelector('[data-item-revise-open] button');
    const rect = (el) => el?.getBoundingClientRect();
    const c = rect(card);
    const b = rect(button);
    const badges = rect(head?.querySelector('.variant-card-meta'));
    const sw = rect(head?.querySelector('.variant-mode-switch'));
    return {
      page: { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth },
      card: card ? { scrollWidth: card.scrollWidth, clientWidth: card.clientWidth, left: c.left, right: c.right, top: c.top } : null,
      head: head ? { scrollWidth: head.scrollWidth, clientWidth: head.clientWidth, right: rect(head).right, top: rect(head).top } : null,
      button: b ? { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height, lines: Math.round(b.height / 20) } : null,
      meta: badges ? { left: badges.left, right: badges.right, top: badges.top } : null,
      modeSwitch: sw ? { left: sw.left, right: sw.right, top: sw.top, bottom: sw.bottom } : null,
    };
  });
}

function placedTopRight(m, width) {
  check(m.page.scrollWidth <= m.page.clientWidth, `the page scrolls sideways at ${width} px (${m.page.scrollWidth} > ${m.page.clientWidth})`);
  check(m.card && m.card.scrollWidth <= m.card.clientWidth + 1, `the card overflows at ${width} px (${m.card?.scrollWidth} > ${m.card?.clientWidth})`);
  check(m.head && m.head.scrollWidth <= m.head.clientWidth + 1, `the card head overflows at ${width} px`);
  check(m.button && m.button.width > 40, 'the 「문항 수정하기」 button is not drawn');
  check(m.button.right <= m.card.right - 4, `the button sticks out of the card (${m.button.right} > ${m.card.right})`);
  check(Math.abs(m.button.right - m.head.right) <= 2, `the button is not at the right end of the head (${m.button.right} vs ${m.head.right})`);
  check(m.button.top - m.head.top <= 8, `the button is not at the top of the head (${m.button.top} vs ${m.head.top})`);
  check(m.button.left >= m.meta.left, 'the button is left of the badges');
  return `button ${Math.round(m.button.width)}×${Math.round(m.button.height)} at the head's top right, page ${m.page.scrollWidth}/${m.page.clientWidth}, card ${m.card.scrollWidth}/${m.card.clientWidth}`;
}

/* ------------------------------------------------------------------ the run */

let stack = null;
let fixture = null;
let browser = null;
let supabaseCo = -1;

try {
  fs.mkdirSync(SHOTS, { recursive: true });

  await step('local stack started', async () => {
    fixture = await startAiFixture();
    stack = await h.startStack({ aiFixtureUrl: fixture.url, log: (line) => /waiting|trying again/.test(line) && note(line) });
    return `Worker ${stack.origin}, pretend Supabase ${stack.supabaseUrl}; ${stack.clientBuild.reused ? 'client build reused' : `client built in ${stack.clientBuild.seconds} s`}`;
  });

  await step('Worker is wired to the pretend Supabase only', async () => {
    const facts = await proveIsolation(stack);
    return `variables file ${facts.variablesFile}; env ${facts.health.env}; AI keys none`;
  });

  let teacher;
  let seeded;
  let photoId;
  const jobs = async () => {
    const response = await fetch(stack.origin + '/api/ai/jobs', {
      headers: { Authorization: 'Bearer ' + teacher.session.access_token },
    });
    assert.equal(response.status, 200);
    return (await response.json()).jobs;
  };
  await step('teacher signed in, the problem photo kept on the local server, case seeded', async () => {
    browser = await h.launchBrowser();
    teacher = await h.signInTeacher(stack, browser, { outside: 'block', viewport: h.VIEWPORTS.desktop });
    // The photo the teacher uploaded first: a JPEG drawn here (the app keeps crops as JPEG).
    const base64 = await teacher.page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 960;
      c.height = 640;
      const g = c.getContext('2d');
      g.fillStyle = '#fbfaf6';
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#222';
      g.font = 'bold 34px sans-serif';
      g.fillText('7. 원본 문제 (처음 올린 사진)', 40, 70);
      g.font = '28px sans-serif';
      g.fillText('반지름이 10 cm인 큰 원 안에 지름이 10 cm인 작은 원이 있다.', 40, 125);
      g.fillText('색칠한 부분의 넓이는? (단, 원주율은 3.14이다.)', 40, 170);
      g.beginPath();
      g.arc(480, 410, 200, 0, Math.PI * 2);
      g.fillStyle = '#c8c8c8';
      g.fill();
      g.beginPath();
      g.arc(480, 410, 100, 0, Math.PI * 2);
      g.fillStyle = '#fbfaf6';
      g.fill();
      g.lineWidth = 3;
      g.strokeStyle = '#222';
      g.beginPath();
      g.arc(480, 410, 200, 0, Math.PI * 2);
      g.stroke();
      g.beginPath();
      g.arc(480, 410, 100, 0, Math.PI * 2);
      g.stroke();
      return c.toDataURL('image/jpeg', 0.9).split(',')[1];
    });
    const res = await fetch(`${stack.origin}/api/photos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${teacher.session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 'scan', base64 }),
    });
    const body = await res.json();
    check(res.ok && body.id, `POST /api/photos answered ${res.status}: ${JSON.stringify(body).slice(0, 160)}`);
    photoId = body.id;
    const other = h.variantItem({ id: crypto.randomUUID() });
    const ring = ringItem();
    const row = h.caseRow({ teacherId: teacher.user.id, title: '원의 넓이 다시 풀기', unitId: 'u62_circle', items: [other, ring], coreProblem: ringStem(10) });
    row.scan_state.photoId = photoId;
    row.reflect_state.selectedItemId = ring.id;
    row.reflect_state.responseKind = 'auto';
    const [saved] = stack.supabase.seed('cases', row);
    seeded = { id: saved.id, title: saved.title, items: saved.reflect_state.items, ring };
    await h.openTeacherApp(stack, teacher);
    return `${teacher.user.email}; photo ${photoId.slice(0, 8)}… (${Math.round((base64.length * 3) / 4 / 1024)} KB JPEG); case with 2 items, the ring selected`;
  });

  const page = () => teacher.page;
  const card = () => page().locator('article.variant-active-card');
  const reviseButton = () => card().locator('[data-item-revise-open]').getByRole('button', { name: '문항 수정하기' });
  // An old pad keeps the item above its ink. A fresh pad prints that same item under its canvas.
  const activeExam = () => card().locator('.variant-exam-item, [data-practice-paper] .atx-pad-sheet .xs1');
  const stem = () => activeExam().locator('.exam-stem, [data-sheet-part="stem"]');
  const cardFigure = () => activeExam().locator('figure.ac-figure');
  const dialog = () => page().locator('dialog[data-item-revise-dialog]');

  await step('case opened at R on a desktop: 「문항 수정하기」 at the item card’s top right, no overflow', async () => {
    await h.openCase(page(), seeded);
    await stem().filter({ hasText: '반지름이 8 cm' }).waitFor();
    await reviseButton().waitFor();
    const m = await noOverflow(page());
    const where = placedTopRight(m, 1440);
    check(m.modeSwitch && m.button.left >= m.modeSwitch.right - 1, 'on a desktop the button should come after the mode switch');
    await card().scrollIntoViewIfNeeded();
    const file = await save(page(), 'card-desktop-1440', { locator: card().locator('.variant-card-head') });
    await saveRegion(page(), 'card-desktop-1440-item', card().locator('.variant-card-head'), activeExam());
    return `${where}; ${file}`;
  });

  await step('the ring is white inside on screen (pixels of a screenshot of the card)', async () => {
    const img = cardFigure().locator('img');
    await img.waitFor();
    const px = await ringPixels(page(), img);
    const verdict = ringVerdict(px);
    const file = await save(page(), 'ring-card-desktop', { locator: cardFigure() });
    return `${verdict}; the shaded path has ${px.geo.subpaths} subpaths (outline + hole); ${file}`;
  });

  await step('control: the same ring from the shared renderer (no hole cutting) reads as shaded inside', async () => {
    // The pixel check must be able to fail: the shared FigureView's picture of this ring, put on the page at the
    // same size, has to come out with its centre shaded.
    const gated = gateFigure(ringFigure(8));
    const url = svgDataUrl(sceneSvg(gated.scene));
    const size = await cardFigure().locator('img').evaluate((el) => el.getBoundingClientRect().width);
    await page().evaluate(({ url, size }) => {
      const img = document.createElement('img');
      img.id = 'shared-renderer-control';
      img.src = url;
      img.style.cssText = `position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:${size}px;height:auto;z-index:2147483647;background:#fff`;
      document.body.append(img);
      return img.decode();
    }, { url, size });
    const control = page().locator('#shared-renderer-control');
    const px = await ringPixels(page(), control);
    await page().evaluate(() => document.getElementById('shared-renderer-control')?.remove());
    let refused = '';
    try {
      ringVerdict(px);
    } catch (err) {
      refused = err.message;
    }
    check(/small circle is shaded/.test(refused), `the check did not catch the shared renderer's shaded centre (${refused || 'it passed'})`);
    return `shared renderer: inside the small circle ${Math.round(px.hole.shaded * 100)}% grey → refused ("${refused.slice(0, 60)}…")`;
  });

  await step('phone 390/360, tablet 820 and 1100 px: the button at the head’s top right, no overflow, labels whole', async () => {
    const out = [];
    for (const [width, height] of [
      [390, 844],
      [360, 780],
      [820, 1180],
      [1100, 800],
    ]) {
      await page().setViewportSize({ width, height });
      await sleep(250);
      await card().scrollIntoViewIfNeeded();
      const m = await noOverflow(page());
      out.push(`${width}: ${placedTopRight(m, width)}`);
      if (width < 1100) {
        check(m.modeSwitch && m.modeSwitch.top >= m.button.bottom - 2, `at ${width} px the mode switch should sit below the button row`);
        check(m.button.top < m.meta.top + 24, `at ${width} px the button is not on the badges' row`);
      } else {
        check(m.modeSwitch && m.button.left >= m.modeSwitch.right - 1, `at ${width} px the button should come after the mode switch`);
      }
      const cut = await card().locator('.variant-mode-switch [role="radio"]').evaluateAll((els) =>
        els.filter((el) => [el, ...el.querySelectorAll('*')].some((n) => getComputedStyle(n).overflow !== 'visible' && n.scrollWidth > n.clientWidth + 1)).map((el) => el.textContent),
      );
      check(cut.length === 0, `at ${width} px a mode switch label is cut: ${cut.join(', ')}`);
      out.push(await save(page(), `card-${width < 600 ? 'phone' : 'wide'}-${width}`, { locator: card().locator('.variant-card-head') }));
      if (width === 390) await save(page(), 'card-phone-390-screen');
    }
    await page().setViewportSize(h.VIEWPORTS.desktop);
    await sleep(250);
    return out.join('; ');
  });

  await step('the original photo is shown in the original-problem area, whole, and opens large', async () => {
    const area = page().locator('[data-stage-problem="reflect"]');
    const img = area.locator('[data-problem-photo] img').first();
    await img.waitFor({ timeout: 15_000 });
    const facts = await img.evaluate(async (el) => {
      if (!el.complete) await el.decode().catch(() => {});
      const r = el.getBoundingClientRect();
      return { src: el.getAttribute('src')?.slice(0, 23), nw: el.naturalWidth, nh: el.naturalHeight, w: r.width, h: r.height };
    });
    check(facts.src === 'data:image/jpeg;base64,', `the photo is not the uploaded JPEG (src ${facts.src})`);
    check(facts.nw === 960 && facts.nh === 640, `the photo is not the uploaded one (${facts.nw}×${facts.nh})`);
    check(Math.abs(facts.w / facts.h - facts.nw / facts.nh) < 0.02, `the photo is cropped or stretched on screen (${Math.round(facts.w)}×${Math.round(facts.h)})`);
    await area.scrollIntoViewIfNeeded();
    const file = await save(page(), 'original-photo', { locator: area });
    const open = area.getByRole('button', { name: '원본 문제 사진 크게 보기' });
    await open.click();
    const viewer = page().locator('dialog[open]').filter({ has: page().locator('img') });
    await viewer.first().waitFor();
    await sleep(200);
    await save(page(), 'original-photo-large');
    await page().keyboard.press('Escape');
    await until(() => page().locator('dialog[open]').count(), (n) => n === 0, 'the large view did not close on Escape');
    const back = await open.evaluate((el) => document.activeElement === el);
    check(back, 'focus did not return to the photo after the large view closed');
    return `${facts.nw}×${facts.nh} JPEG shown at ${Math.round(facts.w)}×${Math.round(facts.h)} (not cropped); large view opened, Escape closed it, focus back on the photo; ${file}`;
  });

  await step('「그림 다시 그리기」: the words typed in 「그림 요청」 leave as teacherRequest', async () => {
    const asked = '작은 원은 흰색으로 비우고 나머지만 색칠';
    const bodies = [];
    fixture.on('/api/ai/redraw-figure', async (body) => {
      bodies.push(body);
      return { result: { figure: ringFigure(8), note: '' }, meta: META };
    });
    const tools = card().locator('.variant-figure-tools');
    const field = tools.locator('textarea[name="teacherRequest"]');
    await field.fill(asked);
    await tools.getByRole('button', { name: '그림 다시 그리기' }).click();
    await until(async () => bodies.length, (n) => n === 1, 'no request reached /api/ai/redraw-figure');
    await until(() => tools.getByRole('button', { name: '그림 다시 그리기' }).isEnabled(), Boolean, 'the redraw did not finish');
    fixture.off('/api/ai/redraw-figure');
    const body = bodies[0];
    check(body.teacherRequest === asked, `teacherRequest was ${JSON.stringify(body.teacherRequest)}`);
    check(body.currentFigure?.kind === 'geometry', 'the figure to change was not sent along as currentFigure');
    check(body.prompt === ringStem(8), 'the redraw was not for the item on the card');
    await stem().filter({ hasText: '반지름이 8 cm' }).waitFor();
    return `body.teacherRequest = "${body.teacherRequest}", currentFigure sent, prompt of the card's item`;
  });

  await step('failures are said in words: a provider key error (402) opens the app’s key notice, a refusal (502) shows its reason', async () => {
    fixture.on('/api/ai/revise-item', () => ({
      status: 402, body: { code: 'PERSONAL_KEY_REQUIRED', error: '개인 API 키가 필요합니다.', tiersAttempted: ['operator'] },
    }));
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    await dialog().locator('textarea[name="reviseRequest"]').fill('문장을 더 간결하게');
    await dialog().getByRole('button', { name: '수정안 만들기' }).click();
    await dialog().waitFor({ state: 'hidden' });
    const notice = page().getByRole('dialog', { name: '개인 API 키 연결 필요' });
    await notice.waitFor();
    assert.ok((await jobs()).some((job) => job.kind === 'revise-item' && job.status === 'failed' && job.error?.status === 402));
    check((await page().locator('dialog[open]').count()) === 1, 'two dialogs are open at once');
    await notice.getByRole('button', { name: 'AI 없이 기본 모드 쓰기' }).click();
    await notice.waitFor({ state: 'hidden' });
    // A refusal from the route is shown in the dialog, as an alert, and nothing changes.
    fixture.on('/api/ai/revise-item', () => ({
      status: 502, body: { error: 'AI가 수정안을 내지 못했어요. 요청을 조금 바꿔 다시 시도해 주세요.' },
    }));
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    check((await dialog().locator('textarea[name="reviseRequest"]').inputValue()) === '문장을 더 간결하게', 'the request typed before was lost');
    await dialog().getByRole('button', { name: '수정안 만들기' }).click();
    const alert = dialog().locator('[role="alert"]').filter({ hasText: '수정안을 내지 못했어요' });
    await alert.waitFor();
    assert.ok((await jobs()).some((job) => job.kind === 'revise-item' && job.status === 'failed' && job.error?.status === 502));
    check(await dialog().getByRole('button', { name: '바꾸기', exact: true }).isDisabled().catch(() => true), '「바꾸기」 is usable without a revision');
    const disabled = await dialog().getByRole('button', { name: '바꾸기', exact: true }).getAttribute('aria-disabled');
    check(disabled === 'true', '「바꾸기」 is not held without a revision');
    await save(page(), 'dialog-error');
    fixture.off('/api/ai/revise-item');
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    await stem().filter({ hasText: '반지름이 8 cm' }).waitFor();
    return '402 in the stored job: the dialog closed and the app’s 「개인 API 키 연결 필요」 opened alone; 502: its reason shown as an alert, 「바꾸기」 held, the card unchanged';
  });

  const revisions = [];
  let reviseAnswer = revisionSix();
  await step('「문항 수정하기」 opens the dialog with focus in the request field; a fixed revision is compared side by side', async () => {
    fixture.on('/api/ai/revise-item', async (body) => {
      revisions.push(body);
      await sleep(400); // long enough for the busy state to be seen
      return { result: { item: reviseAnswer }, meta: META };
    });
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    const role = await dialog().evaluate((el) => ({ tag: el.tagName, open: el.open, label: document.getElementById(el.getAttribute('aria-labelledby') || '')?.textContent || '' }));
    check(role.tag === 'DIALOG' && role.open && /문항 수정하기/.test(role.label), `the dialog is not a named modal dialog (${JSON.stringify(role)})`);
    const focus = await page().evaluate(() => ({ name: document.activeElement?.getAttribute('name'), inDialog: Boolean(document.activeElement?.closest('dialog[data-item-revise-dialog]')) }));
    check(focus.inDialog && focus.name === 'reviseRequest', `focus is not in the request field (${JSON.stringify(focus)})`);
    // An empty request (blanks only) is said in words, next to the field, and nothing is sent.
    await dialog().locator('textarea[name="reviseRequest"]').fill('  \n ');
    await dialog().getByRole('button', { name: '수정안 만들기' }).click();
    await dialog().getByText('어떻게 고칠지 적어 주세요.').waitFor();
    check((await dialog().locator('textarea[name="reviseRequest"]').getAttribute('aria-invalid')) === 'true', 'the field is not marked invalid');
    check(await dialog().locator('textarea[name="reviseRequest"]').evaluate((el) => document.activeElement === el), 'focus did not go back to the field');
    check(revisions.length === 0, 'an empty request was sent');
    await dialog().locator('textarea[name="reviseRequest"]').fill('');
    await dialog().getByRole('button', { name: '숫자를 더 쉽게' }).click();
    const field = dialog().locator('textarea[name="reviseRequest"]');
    await field.press('End');
    await field.pressSequentially(', 반지름은 6 cm로');
    check((await field.inputValue()) === '숫자를 더 쉽게, 반지름은 6 cm로', `the field holds ${JSON.stringify(await field.inputValue())}`);
    await dialog().getByRole('button', { name: '수정안 만들기' }).click();
    await dialog().locator('.ai-progress-card[role="status"]').waitFor();
    await dialog().locator('[data-revise-side="revision"]').waitFor();
    check(revisions.length === 1, `${revisions.length} requests to /api/ai/revise-item`);
    const sent = revisions[0];
    check(sent.teacherRequest === '숫자를 더 쉽게, 반지름은 6 cm로', `teacherRequest was ${JSON.stringify(sent.teacherRequest)}`);
    check(sent.item?.prompt === ringStem(8) && sent.item?.points === 3 && sent.item?.difficulty === 'numbers', 'the item sent is not the card’s');
    check(!('attempt' in (sent.item || {})) && !('id' in (sent.item || {})), 'the practice record or id reached the model');
    check(sent.originalProblem === ringStem(10), 'the original problem was not sent');
    const current = await dialog().locator('[data-revise-side="current"]').boundingBox();
    const revised = await dialog().locator('[data-revise-side="revision"]').boundingBox();
    check(current && revised && current.x + current.width <= revised.x + 1 && Math.abs(current.y - revised.y) < 4, `the two versions are not side by side (${JSON.stringify({ current, revised })})`);
    const changed = await dialog().locator('[data-revise-changes]').getAttribute('data-revise-changes');
    check(/발문/.test(changed) && /그림/.test(changed) && /정답/.test(changed) && /선택지/.test(changed), `the changes are not named: ${changed}`);
    await dialog().locator('[data-revise-side="revision"]').getByText('반지름이 6 cm').first().waitFor();
    const revisedRing = await ringPixels(page(), dialog().locator('[data-revise-side="revision"] figure.ac-figure img').first());
    ringVerdict(revisedRing);
    await dialog().locator('.item-revise-body').evaluate((el) => el.scrollTo({ top: 0 }));
    const file = await save(page(), 'dialog-compare-desktop');
    await dialog().locator('[data-item-revise-compare]').scrollIntoViewIfNeeded();
    await save(page(), 'dialog-compare-desktop-items');
    return `focus in the field, empty request refused in words, request "${sent.teacherRequest}" sent with the card's item (no id, no practice record), current ${Math.round(current.width)} px | revision ${Math.round(revised.width)} px side by side, changes: ${changed}; ${file}`;
  });

  await step('「닫기」 changes nothing: the card keeps its item and focus returns to 「문항 수정하기」', async () => {
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    const back = await reviseButton().evaluate((el) => document.activeElement === el);
    check(back, 'focus did not return to 「문항 수정하기」');
    await stem().filter({ hasText: '반지름이 8 cm' }).waitFor();
    check((await card().locator('[data-choice-id="2"][aria-checked="true"]').count()) === 1, 'the picked answer ② was lost');
    // Reopen the card with a clean browser profile and freshly authenticated teacher. Only the Worker has the draft.
    const oldSession = teacher.session;
    await teacher.context.close();
    stack.supabase.auth.signOut(oldSession.access_token);
    teacher = await h.signInTeacher(stack, browser, { outside: 'block', label: 'teacher-relogin', viewport: h.VIEWPORTS.desktop });
    assert.notEqual(teacher.session.access_token, oldSession.access_token);
    await h.openTeacherApp(stack, teacher);
    await h.openCase(page(), seeded);
    await reviseButton().click();
    await dialog().locator('[data-revise-side="revision"]').getByText('반지름이 6 cm').first().waitFor();
    check(await dialog().locator('textarea[name="reviseRequest"]').inputValue() === '숫자를 더 쉽게, 반지름은 6 cm로', 'the saved revision did not restore the original teacher request');
    await page().keyboard.press('Escape');
    await dialog().waitFor({ state: 'hidden' });
    await sleep(1200); // the case store saves after a pause: nothing must have been saved for the ring
    const [row] = stack.supabase.rows('cases', (r) => r.id === seeded.id);
    const kept = row.reflect_state.items.find((it) => it.id === seeded.ring.id);
    check(kept?.prompt === ringStem(8), 'the saved case changed after 「닫기」');
    check(revisions.length === 1, 'reopening the saved draft sent another request');
    return 'stem still radius 8, ② still picked, saved case unchanged; fresh login and the ordinary item button restored the draft and request; Escape closed it with no extra call';
  });

  await step('「바꾸기」 warns before the answer and the pad ink are dropped; 「취소」 keeps everything', async () => {
    await reviseButton().click();
    await dialog().locator('[data-revise-side="revision"]').waitFor();
    await dialog().getByRole('button', { name: '바꾸기', exact: true }).click();
    const alert = page().getByRole('alertdialog');
    await alert.waitFor();
    const text = oneLine(await alert.innerText());
    check(text.includes('이 문항의 풀이 기록과 연습장 필기는 지워져요'), `the warning does not say it: ${text}`);
    check(text.includes('이미 발급한 영수증은 바뀌지 않아요'), `the warning does not mention issued receipts: ${text}`);
    check(/고른 답·채점 기록과 연습장 필기/.test(text), `the warning does not say what is there: ${text}`);
    const first = await page().evaluate(() => document.activeElement?.textContent?.trim());
    check(first === '취소', `focus in the warning is on ${JSON.stringify(first)}, not on 「취소」`);
    // The warning fades in: wait until it is drawn whole before the screenshot.
    await until(() => alert.evaluate((el) => Number(getComputedStyle(el.closest('dialog') || el).opacity)), (o) => o > 0.99, 'the warning did not finish appearing');
    await sleep(250);
    const file = await save(page(), 'dialog-replace-warning');
    await alert.getByRole('button', { name: '취소' }).click();
    await alert.waitFor({ state: 'hidden' });
    check(await dialog().isVisible(), 'cancelling the warning closed the revise dialog');
    await stem().filter({ hasText: '반지름이 8 cm' }).waitFor({ state: 'attached' });
    return `"${text.slice(0, 120)}…"; ${file}`;
  });

  await step('「지우고 바꾸기」 replaces the item in its place: same id and position, new stem and figure, work cleared', async () => {
    await dialog().getByRole('button', { name: '바꾸기', exact: true }).click();
    const alert = page().getByRole('alertdialog');
    await alert.waitFor();
    await alert.getByRole('button', { name: '지우고 바꾸기' }).click();
    await dialog().waitFor({ state: 'hidden' });
    await stem().filter({ hasText: '반지름이 6 cm' }).waitFor();
    const pills = await page().locator('.variant-pill-btn').count();
    check(pills === 2, `the list has ${pills} items`);
    const activePill = await page().locator('.variant-pill-btn[aria-pressed="true"] .variant-pill-idx').innerText();
    check(activePill.trim() === '2', `the revised item is not in the second place (${activePill})`);
    check((await card().locator('[data-choice-id][aria-checked="true"]').count()) === 0, 'the old picked answer is still shown');
    check(/\[3점\]/.test(await stem().innerText()), 'the 배점 [3점] was lost');
    const focused = await reviseButton().evaluate((el) => document.activeElement === el);
    check(focused, 'focus is not on the new card’s 「문항 수정하기」');
    const row = await until(
      () => stack.supabase.rows('cases', (r) => r.id === seeded.id)[0],
      (r) => r?.reflect_state?.items?.[1]?.prompt === ringStem(6),
      'the replaced item was not saved',
      15_000,
    );
    const saved = row.reflect_state.items[1];
    check(saved.id === seeded.ring.id, 'the item id changed');
    check(saved.difficulty === 'numbers' && saved.points === 3, 'the kind or 배점 changed');
    check(saved.createdAt === seeded.ring.createdAt, 'the creation time changed');
    check(!saved.attempt?.strokes?.length && !saved.attempt?.selectedId, 'the old answer or ink is still saved');
    check(row.reflect_state.items[0].id === seeded.items[0].id && row.reflect_state.items[0].prompt === seeded.items[0].prompt, 'the other item changed');
    check(saved.answer?.canonical === '84.78', 'the new answer was not saved');
    const file = await saveRegion(page(), 'card-after-replace', card().locator('.variant-card-head'), activeExam());
    return `card shows radius 6 with [3점], item 2 of 2 with the same id, no answer picked, pad ink gone, focus on 「문항 수정하기」, saved case updated; ${file}`;
  });

  await step('the replaced ring is white inside on screen too', async () => {
    const paper = card().locator('[data-practice-paper]');
    if (await paper.count()) {
      await paper.locator('.xs1[data-sheet-fonts="ok"] [data-sheet-part="fig"] img').waitFor();
      check(await activeExam().count() === 1, 'the printed item appears twice');
    }
    const img = cardFigure().locator('img');
    const px = await ringPixels(page(), img);
    const verdict = ringVerdict(px);
    const file = await save(page(), 'ring-after-replace', { locator: cardFigure() });
    const ink = await card().locator('canvas').count();
    return `${verdict}; ${ink} pad canvas(es); ${file}`;
  });

  await step('on a phone the dialog fills the screen, stacks the two versions, and has no sideways scroll', async () => {
    await page().setViewportSize(h.VIEWPORTS.phone);
    await sleep(250);
    reviseAnswer = revisionSix({ prompt: '반지름이 6 cm인 큰 원 안에 지름이 6 cm인 작은 원이 있다. 색칠한 부분의 넓이는? (단, 원주율은 3.14이다.)' });
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    const variant = await dialog().getAttribute('data-variant');
    check(variant === 'fullscreen', `the dialog is ${variant} on a phone`);
    await dialog().getByRole('button', { name: '문장을 더 간결하게 다듬기' }).click();
    await dialog().getByRole('button', { name: '수정안 만들기' }).click();
    await dialog().locator('[data-revise-side="revision"]').waitFor();
    const current = await dialog().locator('[data-revise-side="current"]').boundingBox();
    const revised = await dialog().locator('[data-revise-side="revision"]').boundingBox();
    check(current && revised && revised.y >= current.y + current.height - 1 && Math.abs(current.x - revised.x) < 2, `the versions are not one above the other (${JSON.stringify({ current, revised })})`);
    const sizes = await dialog().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const body = el.querySelector('.item-revise-body');
      return { w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight, bodyScroll: body.scrollWidth, bodyClient: body.clientWidth };
    });
    check(sizes.w >= sizes.vw - 1, `the dialog is ${sizes.w} px wide on a ${sizes.vw} px screen`);
    check(sizes.bodyScroll <= sizes.bodyClient + 1, `the dialog scrolls sideways (${sizes.bodyScroll} > ${sizes.bodyClient})`);
    const foot = await dialog().locator('.item-revise-foot').boundingBox();
    check(foot && foot.height < 0.25 * sizes.vh, `the dialog's foot takes ${Math.round(foot?.height)} of ${sizes.vh} px`);
    check(revisions.at(-1)?.teacherRequest === '문장을 더 간결하게 다듬기', `the phone request was ${JSON.stringify(revisions.at(-1)?.teacherRequest)}`);
    await dialog().locator('.item-revise-body').evaluate((el) => el.scrollTo({ top: 0 }));
    const top = await save(page(), 'dialog-phone-390');
    await dialog().locator('[data-revise-side="revision"]').scrollIntoViewIfNeeded();
    const compared = await save(page(), 'dialog-phone-390-compare');
    await page().setViewportSize({ width: 360, height: 780 });
    await sleep(250);
    const narrow = await dialog().evaluate((el) => {
      const body = el.querySelector('.item-revise-body');
      const foot = el.querySelector('.item-revise-foot');
      return { body: [body.scrollWidth, body.clientWidth], foot: [foot.scrollWidth, foot.clientWidth] };
    });
    check(narrow.body[0] <= narrow.body[1] + 1 && narrow.foot[0] <= narrow.foot[1] + 1, `at 360 px the dialog scrolls sideways (${JSON.stringify(narrow)})`);
    await save(page(), 'dialog-phone-360');
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    await stem().filter({ hasText: '그림과 같이 반지름이 6 cm' }).waitFor();
    await page().setViewportSize(h.VIEWPORTS.desktop);
    return `variant ${variant}, ${Math.round(sizes.w)}×${Math.round(sizes.h)} on ${sizes.vw}×${sizes.vh}, stacked, foot ${Math.round(foot.height)} px, no sideways scroll at 390 or 360; 「닫기」 left the card as it was; ${top}, ${compared}`;
  });

  await step('a figure drawing still running when 「바꾸기」 lands does not touch the new item', async () => {
    reviseAnswer = revisionSix({ prompt: ringStem(6, '색칠한 부분의 넓이를 구하시오. (단, 원주율은 3.14이다.)'), responseKind: 'multiple-choice' });
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    await dialog().locator('textarea[name="reviseRequest"]').fill('발문을 「구하시오」로');
    await dialog().getByRole('button', { name: /수정안 만들기|다시 요청/ }).click();
    await until(() => dialog().locator('[data-revise-side="revision"]').getByText('구하시오').count(), (n) => n > 0, 'the revision did not arrive');
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let asked = 0;
    fixture.on('/api/ai/redraw-figure', async (body) => {
      asked += 1;
      await held;
      return { result: { figure: ringFigure(8), note: '' }, meta: META };
    });
    const tools = card().locator('.variant-figure-tools');
    await tools.getByRole('button', { name: '그림 다시 그리기' }).click();
    await until(async () => asked, (n) => n === 1, 'the redraw was not asked for');
    const drawing = (await jobs()).find((job) => job.kind === 'redraw-figure' && job.status === 'running');
    assert.ok(drawing, 'the pending drawing was not recorded on the server');
    await reviseButton().click();
    await dialog().locator('[data-revise-side="revision"]').waitFor();
    await dialog().getByRole('button', { name: '바꾸기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    await stem().filter({ hasText: '구하시오' }).waitFor();
    release();
    const completed = await until(async () => (await jobs()).find((job) => job.id === drawing.id),
      (job) => job?.status === 'completed', 'the pending drawing did not finish');
    assert.equal(completed.applied, false, 'the stale drawing replaced the revised item');
    await until(() => tools.getByRole('button', { name: '그림 다시 그리기' }).isEnabled(), Boolean, 'the drawing did not settle');
    fixture.off('/api/ai/redraw-figure');
    // What the card draws: the caption in the SVG's own <title> (the img's alt is the item's label).
    const drawn = await cardFigure().locator('img').evaluate((el) => {
      const b64 = (el.getAttribute('src') || '').split(',')[1] || '';
      const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      return new DOMParser().parseFromString(text, 'image/svg+xml').querySelector('title')?.textContent || '';
    });
    check(/반지름이 6 cm/.test(drawn || ''), `the card's figure is now ${JSON.stringify(drawn)}`);
    const toasts = await page().getByText('그림을 다시 그렸습니다.').count();
    check(toasts === 0, 'the held drawing was announced as the new item’s');
    const saved = await until(
      () => stack.supabase.rows('cases', (r) => r.id === seeded.id)[0]?.reflect_state?.items?.[1],
      (it) => /구하시오/.test(it?.prompt || ''),
      'the replacement was not saved',
    );
    check(/반지름이 6 cm/.test(saved.figure?.caption || ''), `the saved figure is ${JSON.stringify(saved.figure?.caption)}`);
    return `held radius-8 drawing released after 「바꾸기」: the card and the saved item keep the radius-6 figure ("${(drawn || '').slice(0, 30)}…"), no 「그림을 다시 그렸습니다」`;
  });

  await step('「직접 고치기」 opens the editor; after a hand edit the earlier draft remains available for explicit review', async () => {
    // A revision that changes only the hint: both sides show their hint, and only 「힌트」 is named as changed.
    reviseAnswer = revisionSix({ prompt: ringStem(6, '색칠한 부분의 넓이를 구하시오. (단, 원주율은 3.14이다.)'), hint: '두 원의 반지름을 먼저 찾아 보세요.' });
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    await dialog().locator('textarea[name="reviseRequest"]').fill('힌트를 더 친절하게');
    await dialog().getByRole('button', { name: /수정안 만들기|다시 요청/ }).click();
    await dialog().locator('[data-revise-side="revision"]').getByText('두 원의 반지름을 먼저 찾아 보세요.', { exact: true }).waitFor();
    const changed = await dialog().locator('[data-revise-changes]').getAttribute('data-revise-changes');
    check(changed === '힌트', `the changes named are ${JSON.stringify(changed)}`);
    const hints = await dialog().locator('[data-revise-side] dt').filter({ hasText: '힌트' }).count();
    check(hints === 2, `the hint is shown on ${hints} side(s)`);
    await dialog().getByRole('button', { name: '직접 고치기' }).click();
    await dialog().waitFor({ state: 'hidden' });
    await card().locator('.variant-author-editor').waitFor();
    const checked = await card().getByRole('radio', { name: '문항 편집 · 저작' }).getAttribute('aria-checked');
    check(checked === 'true', 'the 「문항 편집 · 저작」 tab is not the selected one');
    const [row] = stack.supabase.rows('cases', (r) => r.id === seeded.id);
    const before = row.reflect_state.items[1].prompt;
    check(/구하시오/.test(before), 'the item changed');
    // Changing the source preserves the unaccepted draft until the teacher compares the versions.
    await card().locator(`#author-title-${seeded.ring.id}`).fill('반지름 6인 고리의 넓이');
    await card().getByRole('radio', { name: '문제 풀기 · 연습장' }).click();
    await card().locator('.variant-author-editor').waitFor({ state: 'detached' });
    await reviseButton().click();
    await dialog().waitFor({ state: 'visible' });
    await dialog().getByText('요청 후 원본 문항이 바뀌었어요', {exact:true}).waitFor();
    await dialog().locator('[data-revise-side="revision"]').getByText('두 원의 반지름을 먼저 찾아 보세요.').waitFor();
    await dialog().getByRole('button', {name: '바꾸기', exact:true}).click();
    await page().getByRole('alertdialog').getByRole('button', {name:'취소', exact:true}).click();
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    return 'after a hand edit the old draft remains visible, changing the current item requires confirmation, and cancelling keeps it';
  });

  await step('a revision sends its drawing instructions on both repair attempts; closing keeps the original', async () => {
    const teacherRequest = '안쪽 원을 비우고 반지름 표시는 오른쪽에 놓아 주세요.';
    const before = await stem().innerText();
    reviseAnswer = revisionSix({ figure: null, figureRepair: { errors: ['그림의 조건을 다시 확인해 주세요.'] } });
    const repairs = [];
    fixture.on('/api/ai/redraw-figure', async (body) => {
      repairs.push(body);
      const result = repairs.length === 1 ? { figure: null, note: '다시 그려 주세요.' } : { figure: ringFigure(6) };
      return { result, meta: META };
    });
    await reviseButton().click();
    await dialog().locator('textarea[name="reviseRequest"]').fill(teacherRequest);
    await dialog().getByRole('button', { name: /수정안 만들기|다시 요청/ }).click();
    const repaired = dialog().locator('[data-revise-side="revision"] figure.ac-figure img');
    await until(() => repairs.length, n => n === 2, 'the revision did not make both drawing attempts');
    await dialog().locator('.ai-progress-card[role="status"]').waitFor({ state: 'hidden' });
    await repaired.waitFor();
    check(repairs.length === 2, `expected two drawing attempts, got ${repairs.length}`);
    for (const [i, body] of repairs.entries()) {
      check(body.teacherRequest === teacherRequest, `drawing attempt ${i + 1} lost the instructions: ${JSON.stringify(body.teacherRequest)}`);
    }
    const verdict = ringVerdict(await ringPixels(page(), repaired));
    fixture.off('/api/ai/redraw-figure');
    await dialog().getByRole('button', { name: '닫기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    check(await stem().innerText() === before, 'closing the repaired draft changed the card');
    return `both attempts kept the teacher’s words; ${verdict}; the card is unchanged`;
  });

  await step('replacing with a figure-free revision removes the printed picture and the saved figure', async () => {
    const text = '반지름이 6 cm, 3 cm인 두 원의 넓이의 차를 구하시오. 원주율은 3.14이다.';
    reviseAnswer = revisionSix({ prompt: text, figure: null, figureText: '' });
    await reviseButton().click();
    await dialog().locator('textarea[name="reviseRequest"]').fill('그림을 빼고 수만 적어 주세요.');
    await dialog().getByRole('button', { name: /수정안 만들기|다시 요청/ }).click();
    const proposed = dialog().locator('[data-revise-side="revision"]');
    await proposed.getByText(text, { exact: false }).first().waitFor();
    check(await proposed.locator('figure.ac-figure img').count() === 0, 'the draft still displays the removed figure');
    await dialog().getByRole('button', { name: '바꾸기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    // Fixed printed lines can put a newline where the card put a space, or omit a
    // line-end space from textContent. Compare every non-whitespace character.
    const matchesStem = (actual) => actual.replace(/\s+/g, '').includes(text.replace(/\s+/g, ''));
    await until(() => stem().innerText(), matchesStem, 'the card did not display the figure-free stem');
    const paper = card().locator('[data-practice-paper]');
    if (await paper.count()) {
      const printed = paper.locator('.xs1[data-sheet-fonts="ok"] [data-sheet-part="stem"]');
      await until(() => printed.innerText(), matchesStem, 'the paper did not print the figure-free stem');
    }
    check(await cardFigure().count() === 0, 'the new card still displays the removed figure');
    const stored = await until(
      () => stack.supabase.rows('cases', (r) => r.id === seeded.id)[0]?.reflect_state?.items?.[1],
      (it) => it?.prompt === text,
      'the figure-free item was not saved',
    );
    check(stored.figure === null, 'the removed figure is still stored');
    return 'the revision, the replaced card and the saved item have no figure';
  });

  let originalReceipt;
  let originalSnapshot;
  let originalStroke;
  let revisedReceipt;
  const originalInk = [235, 315, 565, 345];
  const revisedInkArea = [335, 405, 665, 435];
  const studentFigures = (studentPage) =>
    studentPage.locator(h.SELECTORS.padSection('reconstructed')).locator('.xs1 [data-sheet-part="fig"] img');
  const readStrokes = async (receipt) =>
    (await h.readWorkspace(stack, teacher.session, receipt.id)).state.items.reconstructed.strokes;

  await step('the original QR prints the figure-free question and saves student ink', async () => {
    originalReceipt = await h.issueReceipt(stack, page());
    await h.closeReceiptDialog(page());
    originalSnapshot = (await h.readPublicReceipt(stack, originalReceipt.shareToken)).snapshot;
    check(!originalSnapshot.reconstructedItem.figure, 'the original receipt unexpectedly contains a figure');
    const student = await h.newStudentContext(stack, browser, { outside: 'block' });
    await h.openStudentReceipt(student.page, originalReceipt.shareUrl);
    await h.waitForSheet(student.page);
    check(await studentFigures(student.page).count() === 0, 'the original student paper has a figure');
    await h.drawStroke(student.page, { points: [[250, 330], [550, 330]] });
    const strokes = await until(() => readStrokes(originalReceipt), (saved) => saved.length === 1, 'original student ink was not saved');
    [originalStroke] = strokes;
    await student.context.close();
    return 'original QR opened on a phone, one stroke saved';
  });

  await step('a figure-only revision opens as a new student paper with the revised figure and no prior ink', async () => {
    reviseAnswer = revisionSix({ prompt: originalSnapshot.reconstructedItem.prompt });
    await reviseButton().click();
    await dialog().locator('textarea[name="reviseRequest"]').fill('발문과 선택지는 그대로 두고 두 원의 그림만 추가해 주세요.');
    await dialog().getByRole('button', { name: /수정안 만들기|다시 요청/ }).click();
    await dialog().locator('[data-revise-side="revision"] figure.ac-figure img').waitFor();
    await dialog().getByRole('button', { name: '바꾸기', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });
    await cardFigure().locator('img').waitFor();
    revisedReceipt = await h.issueReceipt(stack, page());
    await h.closeReceiptDialog(page());
    assert.notEqual(revisedReceipt.shareToken, originalReceipt.shareToken);
    const revised = (await h.readPublicReceipt(stack, revisedReceipt.shareToken)).snapshot.reconstructedItem;
    const withoutFigure = (item) => ({ ...item, figure: undefined, figurePresentation: undefined });
    assert.deepEqual(withoutFigure(revised), withoutFigure(originalSnapshot.reconstructedItem), 'the test must change only the figure');
    assert.deepEqual(revised.figure, ringFigure(6));
    const student = await h.newStudentContext(stack, browser, { outside: 'block' });
    await h.openStudentReceipt(student.page, revisedReceipt.shareUrl);
    await h.waitForSheet(student.page);
    assert.equal(await studentFigures(student.page).count(), 1, 'new QR printed the original figure-free sheet');
    assert.deepEqual(await readStrokes(revisedReceipt), [], 'new QR inherited ink from the original version');
    await h.drawStroke(student.page, { points: [[350, 420], [650, 420]] });
    await until(() => readStrokes(revisedReceipt), (saved) => saved.length === 1, 'revised sheet ink was not saved');
    await student.context.close();
    return 'same prompt and choices, revised ring printed, separate ink saved';
  });

  await step('the old link retains its paper and ink, and reissuing the unchanged revision shares its note', async () => {
    const old = await h.newStudentContext(stack, browser, { outside: 'block' });
    await h.openStudentReceipt(old.page, originalReceipt.shareUrl);
    await h.waitForSheet(old.page);
    assert.equal(await studentFigures(old.page).count(), 0);
    await h.waitForInk(old.page, { rect: originalInk });
    assert.deepEqual((await h.readPublicReceipt(stack, originalReceipt.shareToken)).snapshot, originalSnapshot);
    assert.deepEqual(await readStrokes(originalReceipt), [originalStroke]);
    await old.context.close();
    const same = await h.issueReceipt(stack, page());
    await h.closeReceiptDialog(page());
    assert.notEqual(same.shareToken, revisedReceipt.shareToken);
    const revisedInk = await readStrokes(revisedReceipt);
    assert.equal(revisedInk.length, 1);
    assert.notEqual(revisedInk[0].id, originalStroke.id);
    assert.deepEqual(await readStrokes(same), revisedInk);
    const duplicate = await h.newStudentContext(stack, browser, { outside: 'block' });
    await h.openStudentReceipt(duplicate.page, same.shareUrl);
    await h.waitForSheet(duplicate.page);
    assert.equal(await studentFigures(duplicate.page).count(), 1);
    await h.waitForInk(duplicate.page, { rect: revisedInkArea });
    await duplicate.context.close();
    return 'old QR and identical reissue each showed their own stored ink in a fresh browser';
  });

  await step('simultaneous first issues of an identical sheet share student ink and a changed condition keeps its own note', async () => {
    const item = h.variantItem({ prompt: '조건을 읽고 알맞은 답을 고르세요.', box: { kind: 'conditions', items: ['AB = 3'] } });
    const issue = (variant) => h.issueReceiptByApi(stack, teacher.session, { item: variant, caseId: seeded.id });
    const [first, second, different] = await Promise.all([
      issue(item), issue(item), issue({ ...item, box: { kind: 'conditions', items: ['AB = 5'] } }),
    ]);
    assert.equal(new Set([first.shareToken, second.shareToken, different.shareToken]).size, 3);
    const student = await h.newStudentContext(stack, browser, { outside: 'block' });
    await h.openStudentReceipt(student.page, first.shareUrl);
    await h.waitForSheet(student.page);
    await h.drawStroke(student.page, { points: [[250, 330], [550, 330]] });
    const strokes = await until(() => readStrokes(first), (saved) => saved.length === 1, 'first QR did not save ink');
    assert.deepEqual(await readStrokes(second), strokes);
    assert.deepEqual(await readStrokes(different), []);
    await student.context.close();
    return 'three parallel teacher requests, one mobile stroke visible to the identical QR only';
  });

  await step('no page errors', async () => {
    const errors = h.pageErrors(stack);
    check(errors.length === 0, `${errors.length} uncaught error(s): ${errors.slice(0, 3).join(' | ')}`);
    const dialogs = stack.contexts.flatMap((entry) => entry.net.dialogs);
    check(dialogs.length === 0, `a browser dialog appeared: ${dialogs[0]}`);
    // Provider failures are stored on the job and polled successfully by the browser.
    const consoleErrors = stack.contexts.flatMap((entry) => entry.net.consoleErrors);
    check(consoleErrors.length === 0, `console errors: ${oneLine(consoleErrors.slice(0, 3).join(' | '))}`);
    return `${stack.contexts.length} browser contexts, 0 uncaught errors, 0 browser dialogs, 0 console errors`;
  });

  await step('pretend Supabase answered every Supabase request', async () => {
    const sum = stack.supabase.summary();
    check(sum.refused === 0, `${sum.refused} request(s) carried a key the pretend server did not issue`);
    check(sum.unhandled === 0, `${sum.unhandled} request(s) asked for something the pretend server does not reproduce: ${JSON.stringify(stack.supabase.unhandled.slice(0, 2))}`);
    check(sum.unknownColumns === 0, `a request named a column the production tables do not have: ${stack.supabase.unknownColumns[0]?.why}`);
    check(sum.crashes === 0, `the pretend server crashed on ${sum.crashes} request(s)`);
    return `${sum.total} requests: Worker ${sum.byCaller.worker || 0}, browser ${sum.byCaller.browser || 0}; refused 0, not reproduced 0, unknown columns 0`;
  });
} finally {
  if (stack) {
    supabaseCo = h.supabaseCoRequests(stack).length;
    if (failed) {
      for (const entry of stack.contexts) {
        for (const [i, p] of entry.context.pages().entries()) {
          await p.screenshot({ path: path.join(SHOTS, `failed-${entry.label}-${i}.png`) }).catch(() => {});
        }
      }
      note(`screenshots of the moment it stopped: ${path.relative(REPO_ROOT, SHOTS)}`);
      note(`Worker log: ${path.relative(REPO_ROOT, stack.wranglerLog || '')}`);
      const errors = h.pageErrors(stack);
      if (errors.length) note(`page errors: ${oneLine(errors.slice(0, 3).join(' | '))}`);
      const consoleErrors = stack.contexts.flatMap((entry) => entry.net.consoleErrors);
      if (consoleErrors.length) note(`console errors: ${oneLine(consoleErrors.slice(0, 3).join(' | '))}`);
    }
  }
  await browser?.close().catch(() => {});
  await fixture?.close();
  await stack?.stop().catch((err) => {
    failed = true;
    console.log(`FAIL local stack stopped ${oneLine(err?.message || err)}`);
  });
}

if (supabaseCo >= 0) console.log(`supabase.co requests: ${supabaseCo}`);
if (!failed && supabaseCo === 0) {
  console.log('LOCAL REVISE CHECKS PASSED');
  process.exit(0);
}
process.exit(1);
