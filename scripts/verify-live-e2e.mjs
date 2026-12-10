#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { runLiveChecks } from '../tests/e2e/live-solution.mjs';

const require = createRequire(import.meta.url);
const viewports = [
  { width: 390, height: 844 },
  { width: 820, height: 1180 },
  { width: 1366, height: 1024 },
  { width: 1600, height: 900 },
];

async function withReceiptPair(browser, { baseURL, receipt, viewport, teacherStorageState }, check) {
  const teacherContext = await browser.newContext({ baseURL, viewport, storageState: teacherStorageState });
  try {
    const studentContext = await browser.newContext({ baseURL, viewport });
    try {
      const [student, teacher] = await Promise.all([studentContext.newPage(), teacherContext.newPage()]);
      // Both identifiers come from the same issuance. Use the local origin even if shareUrl points to production.
      await check({
        student,
        teacher,
        studentPath: '/' + encodeURIComponent(receipt.shareToken),
        workspacePath: '/api/receipts/' + encodeURIComponent(receipt.id) + '/live/workspace',
      });
    } finally {
      await studentContext.close();
    }
  } finally {
    await teacherContext.close();
  }
}

function launchBrowser(engine = 'Chrome') {
  const playwright = require(require.resolve('playwright', { paths: [import.meta.dirname, '/opt/homebrew/lib'] }));
  if (engine === 'WebKit') return playwright.webkit.launch({ executablePath: process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH });
  return playwright.chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
}

async function checkHarness() {
  const browser = await launchBrowser();
  const baseURL = 'http://receipt.test';
  const receipt = { id: '67d2e63d-a9d9-4f08-ba6b-371904643dfa', shareToken: 'QA7M2P' };
  const marker = 'live-e2e-role';
  const teacherStorageState = {
    cookies: [],
    origins: [{ origin: baseURL, localStorage: [{ name: marker, value: 'teacher' }] }],
  };

  try {
    for (const viewport of viewports) {
      await withReceiptPair(browser, { baseURL, receipt, viewport, teacherStorageState }, async ({
        student, teacher, studentPath, workspacePath,
      }) => {
        // Serve blank same-origin documents in memory. No app, Worker, or login service is contacted.
        for (const page of [student, teacher]) {
          await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>E2E</title>' }));
        }
        await Promise.all([student.goto(studentPath), teacher.goto('/')]);
        assert.equal(new URL(student.url()).pathname, '/' + receipt.shareToken);
        assert.equal(workspacePath, '/api/receipts/' + receipt.id + '/live/workspace');
        for (const page of [student, teacher]) {
          assert.deepEqual(await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), viewport);
        }
        assert.equal(await teacher.evaluate(key => localStorage.getItem(key), marker), 'teacher');
        assert.equal(await student.evaluate(key => localStorage.getItem(key), marker), null);
        await student.evaluate(key => localStorage.setItem(key, 'student'), marker);
        assert.equal(await teacher.evaluate(key => localStorage.getItem(key), marker), 'teacher');
      });
      console.log(`HARNESS OK  ${viewport.width}×${viewport.height}  student + teacher contexts`);
    }
    console.log('Scaffold check complete. Application E2E was not run.');
  } finally {
    await browser.close();
  }
}

async function runLive() {
  const baseURL = new URL(process.env.LIVE_E2E_BASE_URL || 'http://127.0.0.1:5173').origin;
  const statePath = process.env.LIVE_E2E_TEACHER_STATE;
  assert.ok(statePath, 'Set LIVE_E2E_TEACHER_STATE to the QA teacher Playwright storageState file');
  const teacherStorageState = JSON.parse(await readFile(statePath, 'utf8'));
  const origin = teacherStorageState.origins.find(o => o.origin === baseURL);
  const entry = origin?.localStorage.find(e => /^sb-.+-auth-token$/.test(e.name));
  assert.ok(entry, 'No QA teacher session for the requested application origin');
  const token = JSON.parse(entry.value).access_token;
  assert.ok(token, 'QA teacher session is missing its access token');
  const browser = await launchBrowser();
  try {
    for (const viewport of viewports) {
      const label = 'QA-E2E-' + viewport.width + '-' + Date.now().toString(36);
      const snapshot = {
        stage: 'reflect', issuedAt: new Date().toISOString(), title: '풀이 검증', studentLabel: label,
        unitLabel: 'E2E 검증', problemText: '1 + 2의 값을 풀이하세요.',
        reconstructedItem: { title: '덧셈', prompt: '사과 2개와 2개를 합하면 몇 개인가요?', choices: [{ id: 'A', text: '3개' }, { id: 'B', text: '4개' }] },
      };
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const issue = await fetch(baseURL + '/api/receipts', {
        method: 'POST', headers,
        body: JSON.stringify({ snapshot, stage: snapshot.stage, studentLabel: label, unitLabel: snapshot.unitLabel, memoEnabled: true, revealAnswers: false, expireDays: 1,
          answerKey: { reconstructed: { responseKind: 'multiple-choice', choiceId: 'B', canonical: '4개', choices: snapshot.reconstructedItem.choices } } }),
      });
      assert.ok(issue.ok, 'QA receipt issuance HTTP ' + issue.status);
      const receipt = await issue.json();
      try {
        console.log(`Starting ${viewport.width}×${viewport.height}`);
        await withReceiptPair(browser, { baseURL, receipt, viewport, teacherStorageState }, pair =>
          runLiveChecks({ ...pair, receipt, label }));
        const workspace = await fetch(baseURL + '/api/receipts/' + receipt.id + '/live/workspace', { headers });
        assert.ok(workspace.ok, 'Cannot read teacher workspace after reconnect');
        const { state, log } = await workspace.json();
        const reconstructed = state.items.reconstructed;
        assert.equal(reconstructed.pages, 2);
        assert.equal(reconstructed.submitCount, 2);
        assert.equal(reconstructed.strokes.length, 3, 'Unexpected duplicate or missing stroke after reconnect');
        const operations = log.filter(entry => entry.op.item === 'reconstructed').map(entry => entry.op.kind);
        assert.deepEqual(operations.filter(kind => kind !== 'page'), ['add', 'add', 'update', 'erase', 'add', 'add']);
        console.log('Persisted stroke history matches the observed interactions');
      } finally {
        const revoke = await fetch(baseURL + '/api/receipts/' + receipt.id, {
          method: 'PATCH', headers, body: JSON.stringify({ shareEnabled: false }),
        });
        assert.ok(revoke.ok && (await revoke.json()).shareEnabled === false, 'Failed to revoke test receipt: ' + receipt.id);
        const closed = await fetch(baseURL + '/api/public/receipts/' + receipt.shareToken);
        assert.equal(closed.status, 404, 'Revoked public receipt must return 404');
        console.log('Cleanup verified: receipt revoked, public API 404');
      }
    }
  } finally {
    await browser.close();
  }
}

const mode = process.argv[2];
if (mode === '--pad-updates-plan') {
  const { padUpdatesPlan } = await import('../tests/e2e/pad-updates.mjs');
  console.log(JSON.stringify(padUpdatesPlan(), null, 2));
} else if (mode === '--check-pad-updates-harness') {
  const { checkPadUpdatesHarness } = await import('../tests/e2e/pad-updates.mjs');
  for (const engine of ['Chrome', 'WebKit']) {
    const browser = await launchBrowser(engine);
    try {
      await checkPadUpdatesHarness(browser);
      console.log(engine + ' harness OK: 8 mouse drags on an in-memory canvas.');
    } finally {
      await browser.close();
    }
  }
} else if (mode === '--pad-updates-public') {
  const { checkPublicUpdates } = await import('../tests/e2e/pad-updates.mjs');
  const { RELEASE_NOTES } = await import('../src/lib/releaseNotes.ts');
  const uiOrigin = new URL(process.env.LIVE_E2E_BASE_URL || 'http://127.0.0.1:5173').origin;
  const workerOrigin = process.env.LIVE_E2E_WORKER_URL || uiOrigin;
  for (const engine of ['Chrome', 'WebKit']) {
    const browser = await launchBrowser(engine);
    try {
      await checkPublicUpdates(browser, { uiOrigin, workerOrigin, notes: RELEASE_NOTES, viewport: { width: 393, height: 852 } });
      console.log(engine + ' public updates OK: ' + uiOrigin);
    } finally {
      await browser.close();
    }
  }
} else if (mode === '--student-notes-plan') {
  const { studentNotesPlan } = await import('../tests/e2e/student-notes-plan.mjs');
  console.log(JSON.stringify(studentNotesPlan(), null, 2));
} else if (mode === '--check-harness') {
  await checkHarness();
} else if (mode === '--live') {
  await runLive();
} else {
  console.error('Usage: node scripts/verify-live-e2e.mjs --check-harness | --live | --student-notes-plan | --pad-updates-plan | --check-pad-updates-harness | --pad-updates-public');
  process.exitCode = 2;
}
